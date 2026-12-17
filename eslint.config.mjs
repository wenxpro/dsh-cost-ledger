import { createRequire } from 'node:module'

// 依赖装在 packages/cost-ledger；配置放在仓库根以覆盖 server/client/scripts 三处。
const require = createRequire(import.meta.url)
const js = require('./packages/cost-ledger/node_modules/@eslint/js')
const globals = require('./packages/cost-ledger/node_modules/globals')

/** 只开正确性规则，不做风格/格式化（避免大面积格式 diff）。 */
const rules = {
  ...js.configs.recommended.rules,
  'no-unused-vars': ['error', {
    argsIgnorePattern: '^_',
    varsIgnorePattern: '^_',
    caughtErrors: 'none',
    ignoreRestSiblings: true,
  }],
  'no-empty': ['error', { allowEmptyCatch: true }],
  'no-constant-condition': ['error', { checkLoops: false }],
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  'no-var': 'error',
}

export default [
  {
    ignores: ['**/node_modules/**', '.spike/**', 'prices/**', 'docs/**'],
  },
  {
    files: ['packages/cost-ledger/**/*.js', 'scripts/**/*.mjs', 'eslint.config.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules,
  },
  {
    files: ['packages/cost-ledger-client/lib/index.js', 'packages/cost-ledger-client/test/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules,
  },
  {
    // 浏览器半侧是手写 lazy-CJS 脚本（不是 ESM）：单独设置 script + browser 全局。
    files: ['packages/cost-ledger-client/lib/client.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules,
  },
]
