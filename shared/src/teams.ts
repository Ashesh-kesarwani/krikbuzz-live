import type { TeamId, TeamInfo } from './types';

/**
 * Two original franchises with 11-player squads and five bowling options each.
 * Shared so seed, simulator, Ask validation and the web UI never disagree on names.
 */
export const TEAMS: Record<TeamId, TeamInfo> = {
  mum: {
    id: 'mum',
    name: 'Mumbai Mastiffs',
    short: 'MUM',
    players: [
      'Arjun Rane',
      'Kabir Mehta',
      'Rohan Iyer',
      'Vivaan Shah',
      'Aditya Rao',
      'Ishaan Kulkarni',
      'Neel Joshi',
      'Dev Patil',
      'Yash Deshmukh',
      'Arnav Shetty',
      'Rudra Naik',
    ],
    bowlers: ['Dev Patil', 'Yash Deshmukh', 'Arnav Shetty', 'Rudra Naik', 'Kabir Mehta'],
  },
  che: {
    id: 'che',
    name: 'Chennai Chargers',
    short: 'CHE',
    players: [
      'Karthik Vel',
      'Surya Nair',
      'Aravind Menon',
      'Hari Krishnan',
      'Naveen Reddy',
      'Ashwin Pillai',
      'Vijay Anand',
      'Praveen Selvam',
      'Manoj Thevar',
      'Dinesh Raj',
      'Sathish Kumaran',
    ],
    bowlers: ['Praveen Selvam', 'Manoj Thevar', 'Dinesh Raj', 'Ashwin Pillai', 'Naveen Reddy'],
  },
};

export const TEAM_IDS = Object.keys(TEAMS) as TeamId[];

export function teamSide(id: TeamId): { id: TeamId; name: string; short: string } {
  const team = TEAMS[id];
  return { id: team.id, name: team.name, short: team.short };
}

/** First-batting team alternates every cycle for variety. */
export function battingFirstTeam(cycleNumber: number): TeamId {
  return cycleNumber % 2 === 1 ? 'mum' : 'che';
}

export function bowlingTeamFor(battingTeam: TeamId): TeamId {
  return battingTeam === 'mum' ? 'che' : 'mum';
}
