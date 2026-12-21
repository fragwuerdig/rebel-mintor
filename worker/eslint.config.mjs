// Lint config for the Cloudflare Worker. No React rules and no browser
// globals: runtime types come from @cloudflare/workers-types via tsconfig.json.
import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import { globalIgnores } from 'eslint/config'

export default tseslint.config([
  globalIgnores(['dist', '.wrangler']),
  {
    files: ['**/*.{ts,mts}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
  },
])
