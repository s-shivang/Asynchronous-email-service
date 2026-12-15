const ROLES = Object.freeze({
    "email-api": require("./api.role"),
    "email-outbox": require("./outbox.role"),
    "email-worker": require("./worker.role"),
    "email-reconciliation": require("./reconciliation.role"),
    "email-webhook-processor": require("./webhookProcessor.role"),
    "email-bulk-worker": require("./bulkWorker.role"),
});

const getRole = (name) => {
    const role = ROLES[name];
    if (!role) {
        throw new Error(`Unsupported PROCESS_ROLE "${name}". Supported roles: ${Object.keys(ROLES).join(", ")}`);
    }
    return role;
};

module.exports = { ROLES, getRole };
