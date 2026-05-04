// @ts-check
const tseslint = require("typescript-eslint");

module.exports = tseslint.config({
  files: ["src/**/*.ts"],
  extends: [...tseslint.configs.recommended],
  rules: {
    "@typescript-eslint/naming-convention": [
      "warn",
      { selector: "import", format: ["camelCase", "PascalCase"] },
    ],
    "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
    curly: "warn",
    eqeqeq: "warn",
    "no-throw-literal": "warn",
  },
});
