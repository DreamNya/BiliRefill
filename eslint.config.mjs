// @ts-check

import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

/** @type {import("eslint").Linter.RulesRecord} */
const sharedRules = {
    "prefer-const": "error",
    "one-var": ["error", "never"],
    curly: ["error", "all"],
};

const unusedVarsOptions = {
    args: "all",
    argsIgnorePattern: "^_",
    caughtErrors: "all",
    caughtErrorsIgnorePattern: "^_",
    destructuredArrayIgnorePattern: "^_",
    varsIgnorePattern: "^_",
    ignoreRestSiblings: true,
};

export default defineConfig([
    globalIgnores(["dist/", "old/", "coverage/"]),
    {
        files: ["src/**/*.ts", "tests/**/*.ts"],
        extends: [js.configs.recommended, tseslint.configs.recommended],
        languageOptions: {
            ecmaVersion: "latest",
            sourceType: "module",
        },
        rules: {
            ...sharedRules,
            "@typescript-eslint/no-unused-vars": ["warn", unusedVarsOptions],
        },
    },
    {
        files: ["scripts/**/*.mjs", "tests/**/*.mjs", "eslint.config.mjs"],
        extends: [js.configs.recommended],
        languageOptions: {
            ecmaVersion: "latest",
            sourceType: "module",
            globals: {
                ...globals.node,
            },
        },
        rules: {
            ...sharedRules,
            "no-undef": "error",
            "no-unused-vars": ["warn", unusedVarsOptions],
        },
    },
]);
