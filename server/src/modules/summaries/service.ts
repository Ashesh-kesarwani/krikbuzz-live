import type { InningsSummary } from '@krikbuzz/shared';
import { formatOvers, teamSide } from '@krikbuzz/shared';
import { getPool } from '../../db/pool';
import type { EventBus } from '../../realtime/bus';
import { guardAiSummary } from '../ai/guards';
import { AiCircuitOpenError, type AiClient } from '../ai/provider';
import { getSummary } from '../matches/summaries';
import type { InningsEndInfo } from '../simulator/engine';
import { buildTemplateSummary, type InningsSummaryFacts } from './templates';

export const SUMMARY_SYSTEM_PROMPT = [
  'You write a concise innings summary for a T20 cricket match.',
  'Use ONLY the facts in the JSON. Never invent numbers, players, teams, fielding details or events.',
  'Reply with a single JSON object: {"summary": string, "highlights": [string, string, string]}.',
  'summary: 2-3 sentences about the innings and the match situation.',
  'highlights: exactly 3 one-sentence highlights built only from facts (top scorer, bowling, boundaries/powerplay).',
  'No markdown, no emojis, no extra keys.',
].join(' ');

/** Collect all SQL facts for one innings summary in parallel. */
export async function loadSummaryFacts(info: InningsEndInfo): Promise<InningsSummaryFacts> {
  const db = getPool();
  const [scorerResult, bowlerResult, overResult, powerplayResult, cycleResult] = await Promise.all([
    db.query<{ batter: string; runs: number; balls_faced: number; fours: number; sixes: number }>(
      `SELECT b.batter,
              SUM(b.runs_bat)::int AS runs,
              COUNT(*) FILTER (WHERE b.extra_type IS DISTINCT FROM 'wide')::int AS balls_faced,
              COUNT(*) FILTER (WHERE b.runs_bat = 4)::int AS fours,
              COUNT(*) FILTER (WHERE b.runs_bat = 6)::int AS sixes
         FROM balls b
        WHERE b.cycle_id = $1 AND b.innings = $2
        GROUP BY b.batter
       HAVING SUM(b.runs_bat) > 0
        ORDER BY runs DESC, balls_faced ASC, b.batter ASC
        LIMIT 1`,
      [info.cycleId, info.innings],
    ),
    db.query<{ bowler: string; wickets: number; runs_conceded: number; legal_balls: number }>(
      `SELECT b.bowler,
              COUNT(*) FILTER (WHERE b.wicket)::int AS wickets,
              COALESCE(SUM(CASE WHEN b.extra_type IN ('bye', 'legbye') THEN b.runs_bat ELSE b.runs_bat + b.extra_runs END), 0)::int AS runs_conceded,
              COUNT(*) FILTER (WHERE b.legal)::int AS legal_balls
         FROM balls b
        WHERE b.cycle_id = $1 AND b.innings = $2
        GROUP BY b.bowler
        ORDER BY wickets DESC, runs_conceded ASC, legal_balls DESC, b.bowler ASC
        LIMIT 1`,
      [info.cycleId, info.innings],
    ),
    db.query<{ over_no: number; runs: number; wickets: number }>(
      `SELECT b.over_no, SUM(b.total_runs)::int AS runs, COUNT(*) FILTER (WHERE b.wicket)::int AS wickets
         FROM balls b
        WHERE b.cycle_id = $1 AND b.innings = $2
        GROUP BY b.over_no
        ORDER BY runs DESC, b.over_no ASC
        LIMIT 1`,
      [info.cycleId, info.innings],
    ),
    db.query<{ runs: number; wickets: number }>(
      `SELECT COALESCE(SUM(b.total_runs), 0)::int AS runs, COUNT(*) FILTER (WHERE b.wicket)::int AS wickets
         FROM balls b
        WHERE b.cycle_id = $1 AND b.innings = $2 AND b.over_no <= 6`,
      [info.cycleId, info.innings],
    ),
    db.query<{ result_text: string | null }>('SELECT result_text FROM cycles WHERE id = $1', [info.cycleId]),
  ]);

  const scorer = scorerResult.rows[0];
  const bowler = bowlerResult.rows[0];
  const over = overResult.rows[0];
  const powerplay = powerplayResult.rows[0];

  return {
    cycleNumber: info.cycleNumber,
    innings: info.innings,
    battingTeam: teamSide(info.battingTeam).name,
    bowlingTeam: teamSide(info.bowlingTeam).name,
    runs: info.runs,
    wickets: info.wickets,
    overs: formatOvers(info.legalBalls),
    legalBalls: info.legalBalls,
    extras: info.extras,
    fours: info.fours,
    sixes: info.sixes,
    target: info.target,
    chaseTarget: info.innings === 1 ? info.runs + 1 : (info.target ?? info.runs),
    resultText: info.resultText ?? cycleResult.rows[0]?.result_text ?? null,
    topScorer: scorer
      ? {
          player: scorer.batter,
          runs: scorer.runs,
          ballsFaced: scorer.balls_faced,
          fours: scorer.fours,
          sixes: scorer.sixes,
        }
      : null,
    topBowler: bowler
      ? {
          player: bowler.bowler,
          wickets: bowler.wickets,
          runsConceded: bowler.runs_conceded,
          legalBalls: bowler.legal_balls,
        }
      : null,
    bestOver: over ? { over: over.over_no, runs: over.runs, wickets: over.wickets } : null,
    powerplay: powerplay ? { runs: powerplay.runs, wickets: powerplay.wickets } : null,
  };
}

export interface TemplateSummaryResult {
  summary: InningsSummary;
  facts: InningsSummaryFacts;
  created: boolean;
}

/**
 * Store the deterministic summary immediately (idempotent per cycle+innings) and return the
 * stored row. Called right after the innings-ending ball is committed and published.
 */
export async function ensureTemplateSummary(matchId: string, info: InningsEndInfo): Promise<TemplateSummaryResult> {
  const facts = await loadSummaryFacts(info);
  const template = buildTemplateSummary(facts);
  const inserted = await getPool().query(
    `INSERT INTO innings_summaries (match_id, cycle_id, innings, summary, highlights, source)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'template')
     ON CONFLICT (cycle_id, innings) DO NOTHING
     RETURNING id`,
    [matchId, info.cycleId, info.innings, template.summary, JSON.stringify(template.highlights)],
  );
  const summary = await getSummary(info.cycleId, info.innings);
  if (!summary) throw new Error(`Innings summary missing after insert (cycle ${info.cycleId}, innings ${info.innings})`);
  return { summary, facts, created: (inserted.rowCount ?? 0) > 0 };
}

export interface SummaryUpgradeDeps {
  bus: EventBus;
  ai: AiClient;
  logger?: (message: string) => void;
}

/**
 * Ask the AI for a richer summary + 3 highlights from the same SQL facts, validate it with the
 * JSON + numeric/name guard, then update the stored row and broadcast the upgraded `summary`.
 * Any failure (provider down, invalid JSON, hallucinated number) keeps the template summary.
 */
export async function upgradeSummaryWithAi(
  deps: SummaryUpgradeDeps,
  matchId: string,
  info: InningsEndInfo,
  facts: InningsSummaryFacts,
): Promise<boolean> {
  if (!deps.ai.available) return false;
  const logger = deps.logger ?? ((message: string) => console.warn(message));

  let raw: string;
  try {
    raw = await deps.ai.complete({
      system: SUMMARY_SYSTEM_PROMPT,
      user: JSON.stringify({ ...facts, inningsNumber: info.innings }),
      maxTokens: 320,
      temperature: 0.4,
      json: true,
    });
  } catch (error) {
    if (!(error instanceof AiCircuitOpenError)) {
      logger(
        `[ai] innings summary generation failed for cycle ${info.cycleId} innings ${info.innings}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return false;
  }

  const guarded = guardAiSummary(raw, { ...facts, inningsNumber: info.innings });
  if (!guarded.ok) {
    logger(
      `[ai] innings summary rejected for cycle ${info.cycleId} innings ${info.innings} (${guarded.reason}); keeping template`,
    );
    return false;
  }

  // Only upgrade while the row still holds the template summary.
  const updated = await getPool().query(
    `UPDATE innings_summaries
        SET summary = $3, highlights = $4::jsonb, source = 'ai', updated_at = now()
      WHERE cycle_id = $1 AND innings = $2 AND source = 'template'
      RETURNING id`,
    [info.cycleId, info.innings, guarded.value.summary, JSON.stringify(guarded.value.highlights)],
  );
  if (!updated.rowCount) return false;

  const summary = await getSummary(info.cycleId, info.innings);
  if (!summary) return false;
  await deps.bus.publish({ type: 'summary', matchId, summary });
  return true;
}
