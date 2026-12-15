// PM2 process definitions -- one process per retained runtime role, same codebase.
// Environment is read from .env in this directory by src/config/env.js;
// PROCESS_ROLE is the only variable that differs per process.
//
//   pm2 start ecosystem.config.js
//   pm2 start ecosystem.config.js --only email-api
module.exports = {
    apps: [
        {
            name: "email-api",
            script: "src/server.js",
            cwd: __dirname,
            instances: 1,
            exec_mode: "fork",
            kill_timeout: 20000,
            env: { NODE_ENV: "production", PROCESS_ROLE: "email-api" },
        },
        {
            name: "email-outbox",
            script: "src/server.js",
            cwd: __dirname,
            instances: 1,
            exec_mode: "fork",
            kill_timeout: 20000,
            env: { NODE_ENV: "production", PROCESS_ROLE: "email-outbox" },
        },
        {
            name: "email-worker",
            script: "src/server.js",
            cwd: __dirname,
            instances: 1,
            exec_mode: "fork",
            kill_timeout: 20000,
            env: { NODE_ENV: "production", PROCESS_ROLE: "email-worker" },
        },
        {
            name: "email-bulk-worker",
            script: "src/server.js",
            cwd: __dirname,
            instances: 1,
            exec_mode: "fork",
            kill_timeout: 20000,
            env: { NODE_ENV: "production", PROCESS_ROLE: "email-bulk-worker" },
        },
        {
            name: "email-reconciliation",
            script: "src/server.js",
            cwd: __dirname,
            instances: 1,
            exec_mode: "fork",
            kill_timeout: 20000,
            env: { NODE_ENV: "production", PROCESS_ROLE: "email-reconciliation" },
        },
    ],
};
