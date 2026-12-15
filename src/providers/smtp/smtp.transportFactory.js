// Single shared Nodemailer transport for the centralized SMTP configuration.
// Lazily creates one transporter instance per worker process and closes it on
// graceful shutdown.
const nodemailer = require("nodemailer");
const { buildSmtpConfig } = require("./smtp.config");

const buildTransportOptions = (config) => ({
    host: config.host,
    port: config.port,
    secure: Boolean(config.secure),
    requireTLS: Boolean(config.requireTLS),
    auth: config.username && config.password ? { user: config.username, pass: config.password } : undefined,
    connectionTimeout: config.connectionTimeoutMs,
    greetingTimeout: config.greetingTimeoutMs,
    socketTimeout: config.socketTimeoutMs,
    tls: {
        servername: (config.tls && config.tls.servername) || config.host,
        rejectUnauthorized: config.tls ? config.tls.rejectUnauthorized : true,
    },
    pool: false,
});

/**
 * @param {{ env: object, createTransport?: typeof nodemailer.createTransport }} deps
 */
const createSmtpTransport = ({ env, createTransport = nodemailer.createTransport }) => {
    const config = buildSmtpConfig(env);
    let transport = null;

    const get = () => {
        if (!transport) {
            transport = createTransport(buildTransportOptions(config));
        }
        return transport;
    };

    const close = () => {
        if (!transport) return;
        try {
            transport.close();
        } catch {
            // Ignore errors from an already-closed transport during shutdown.
        }
        transport = null;
    };

    return { get, close, config };
};

module.exports = { createSmtpTransport, buildTransportOptions };
