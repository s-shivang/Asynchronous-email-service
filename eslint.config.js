const js = require("@eslint/js");

const nodeGlobals = {
    process: "readonly",
    console: "readonly",
    Buffer: "readonly",
    URL: "readonly",
    URLSearchParams: "readonly",
    fetch: "readonly",
    AbortController: "readonly",
    setTimeout: "readonly",
    clearTimeout: "readonly",
    setInterval: "readonly",
    clearInterval: "readonly",
    setImmediate: "readonly",
    require: "readonly",
    module: "writable",
    exports: "writable",
    __dirname: "readonly",
    __filename: "readonly",
};

module.exports = [
    { ignores: ["node_modules/**", "coverage/**"] },
    js.configs.recommended,
    {
        files: ["**/*.js"],
        languageOptions: { ecmaVersion: 2022, sourceType: "commonjs", globals: nodeGlobals },
        rules: {
            "no-unused-vars": ["error", { argsIgnorePattern: "^_|^next$|^req$|^res$", caughtErrors: "none" }],
            "no-console": "warn",
        },
    },
    {
        files: ["tests/**/*.js", "scripts/**/*.js", "src/db/migrate.js"],
        rules: { "no-console": "off" },
    },
];
