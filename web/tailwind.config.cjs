/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        pitch: {
          950: '#050914',
          900: '#081020',
          800: '#0d1830',
          700: '#132342',
        },
        neon: {
          cyan: '#22e6ff',
          lime: '#b6ff3b',
          amber: '#ffb020',
          pink: '#ff3d81',
        },
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', 'sans-serif'],
        display: ['"Space Grotesk"', 'system-ui', 'sans-serif'],
        body: ['Inter', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
