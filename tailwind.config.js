/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './*.html',
    './news/**/*.html',
  ],
  theme: {
    extend: {
      colors: {
        brandYellow: '#FCC419',
        brandRed: '#E03131',
        ink: '#0A0A0A',
        offWhite: '#FFFBF0',
        borderGray: '#E5E5E5',
      },
      fontFamily: {
        sans: ['Inter', 'sans-serif'],
        display: ['Montserrat', 'sans-serif'],
      },
    },
  },
  plugins: [],
};
