/** @type {import('tailwindcss').Config} */
// Every colour is driven by RGB CSS variables in src/index.css so both themes
// (dark navy + soft glass, and the light lavender/peach theme) stay in sync.
const token = (name) => `rgb(var(${name}) / <alpha-value>)`;

module.exports = {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // `white` / `slate` are intentionally aliased to theme ink tokens:
        // bg-white/5 = subtle ink tint, text-white = strong text, border-white/10 = hairline.
        white: token('--c-ink'),
        slate: {
          50: token('--c-ink'),
          100: token('--c-ink'),
          200: token('--c-body'),
          300: token('--c-body-soft'),
          400: token('--c-muted'),
          500: token('--c-muted-soft'),
          600: token('--c-faint'),
          700: token('--c-faint'),
          800: token('--c-faint'),
          900: token('--c-faint'),
          950: token('--bg'),
        },
        pitch: {
          950: token('--bg'),
          900: token('--bg-elev'),
          800: token('--surface'),
          700: token('--surface-2'),
        },
        neon: {
          cyan: token('--c-violet'),
          lime: token('--c-orange'),
          amber: token('--c-amber'),
          pink: token('--c-rose'),
        },
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        display: ['Oswald', 'Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        body: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
