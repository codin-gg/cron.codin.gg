import neostandard from 'neostandard'

export default [
  ...neostandard({
    env: ['browser'],
    ignores: ['dist/**', 'coverage/**', 'data/**']
  }),
  {
    languageOptions: {
      globals: {
        Temporal: 'readonly'
      }
    }
  }
]
