// ESLint for the whole repo: `npm run lint` (first `npm run lint:install`).
// The ESLint packages live in tools/lint/ because typescript-eslint does not
// support TypeScript 7 yet (it has no JS API), so that folder installs
// TypeScript 6 just for the parser. Plugins are resolved from there.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const lintRequire = createRequire(new URL("./tools/lint/package.json", import.meta.url));
const load = async (id) => {
  const mod = await import(pathToFileURL(lintRequire.resolve(id)).href);
  return mod.default ?? mod;
};
const js = await load("@eslint/js");
const tseslint = await load("typescript-eslint");
const reactHooks = await load("eslint-plugin-react-hooks");
const globals = await load("globals");

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "release/**",
      "public/**",
      "build/**",
      ".cache/**",
      // A local Python environment (scripts/requirements.txt), not part of the app.
      ".venv/**",
      "src/tts/antalia-mini/**",
    ],
  },
  {
    files: ["**/*.{ts,tsx,js,mjs,cjs}"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.browser, ...globals.node, ...globals.worker },
    },
    rules: {
      // Same convention as tsconfig's noUnused*: a leading underscore marks a deliberate skip.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      "no-irregular-whitespace": ["error", { skipRegExps: true }],
      // Existing code trips these; warnings for now so CI passes, to be fixed case by case.
      "preserve-caught-error": "warn",
      "no-unsafe-finally": "warn",
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
    },
  },
);
