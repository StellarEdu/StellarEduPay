module.exports = {
  presets: [
    ['@babel/preset-env', { targets: { node: 'current' } }],
    ['@babel/preset-react', { runtime: 'automatic' }],
  ],
  env: {
    test: {
      presets: [
        ['@babel/preset-env', { targets: { node: 'current' } }],
        ['@babel/preset-react', { runtime: 'automatic' }],
      ],
    },
  },
  // Backend tests run under their own Jest/Babel toolchain (backend/babel.config.js).
  // Keep the root config from being picked up for files inside backend/ so the two
  // trees do not interfere with each other's transforms.
  ignore: [/node_modules/, /^backend\//],
};