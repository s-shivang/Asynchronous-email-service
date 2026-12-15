// Phase 13 hardening follow-up (review): requireCaller() being applied
// correctly TODAY is not the same guarantee as "a future route added under
// /internal/* defaults to no access unless an allowed caller is explicitly
// declared." Without a structural check, a new router mounted in app.js (or
// a new route added inside an existing router file) that forgets to call
// requireCaller() would silently default to "reachable by ANY authenticated
// internal caller" -- not "reachable by none" -- since internalAuth +
// trustedScope only prove a valid token, never a specific caller's authority.
//
// This test walks the REAL Express router tree built by createApp() (not a
// hand-maintained list of paths, which would drift) and asserts, for every
// registered /internal/* leaf route, that a requireCaller()-tagged
// middleware actually runs in its handler chain -- either applied once at
// the router's mount point in app.js (protects every route in that router)
// or individually on each route inside the router file (internalEmail.routes.js's
// mixed-access shape). If a future route is added either way without
// requireCaller(), THIS TEST FAILS -- that is the actual enforcement
// mechanism for "fail closed by default", not just a documented convention.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadEnv } = require("../../src/config/env");
const { createLogger, createMemorySink } = require("../../src/logging/logger");
const { createApp } = require("../../src/app");
const { createReadinessService } = require("../../src/services/readiness.service");
const { createEmailServices } = require("../../src/services");
const { createRepositories } = require("../../src/repositories");
const { testEnvSource, NOTIFICATION_TOKEN } = require("../support/env");

const buildRealApp = () => {
    const env = loadEnv({ source: testEnvSource({ INTERNAL_SERVICE_TOKEN_NOTIFICATION: NOTIFICATION_TOKEN }), loadDotenv: false });
    const logger = createLogger({ level: "debug", sink: createMemorySink() });
    const fakeDb = { withTransaction: async () => {}, query: async () => ({ rows: [] }) };
    const readiness = createReadinessService({ logger, timeoutMs: 100, checks: { database: async () => true } });
    const services = createEmailServices({ env, logger, db: fakeDb, repositories: createRepositories() });
    return createApp({ env, logger, readiness, db: fakeDb, services });
};

/**
 * Walks app._router.stack (Express 4's real internal structure -- verified
 * directly, not assumed) and returns every LEAF route registered under
 * `/internal`, each annotated with whether a requireCaller()-tagged
 * middleware runs in its actual chain -- either shared at the mount point
 * (a middleware layer registered at the SAME regexp as the router layer, in
 * `app.use(path, requireCaller(...), router)`) or per-route inside the
 * router's own stack.
 */
const findInternalRoutes = (app) => {
    const routes = [];

    // Top-level layers sharing the identical regexp object are exactly the
    // args passed to one `app.use(path, ...)` call (verified empirically --
    // Express creates one Layer per middleware/router argument, all with the
    // same `.regexp`). Group them so a mount-level requireCaller can be
    // matched to its router even though they're sibling layers, not parent/child.
    const groups = new Map();
    for (const layer of app._router.stack) {
        if (!layer.regexp || !layer.regexp.source.includes("internal")) continue;
        const key = layer.regexp.source;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(layer);
    }

    for (const [, layers] of groups) {
        const mountLevelProtected = layers.some((l) => l.handle && l.handle.isRequireCallerCheck);
        const routerLayer = layers.find((l) => l.handle && l.handle.stack);
        if (!routerLayer) continue; // a bare middleware mount (e.g. /internal auth chain itself), no leaf routes here

        for (const sub of routerLayer.handle.stack) {
            if (!sub.route) continue; // not a leaf route (shouldn't occur one level deep for these routers, but be safe)
            const routeLevelProtected = sub.route.stack.some((h) => h.handle && h.handle.isRequireCallerCheck);
            routes.push({
                path: sub.route.path,
                methods: Object.keys(sub.route.methods),
                protected: mountLevelProtected || routeLevelProtected,
            });
        }
    }
    return routes;
};

test("every /internal/* leaf route has a requireCaller() check somewhere in its chain (mount-level or per-route) -- fails if a future route omits it", () => {
    const app = buildRealApp();
    const routes = findInternalRoutes(app);

    // Sanity: this must actually find real routes, or the test is vacuously
    // passing because the walk itself is broken (e.g. Express internals
    // changed shape) -- a healthy count proves the walker works.
    assert.ok(routes.length >= 20, `expected to find at least 20 registered /internal/* routes, found ${routes.length} -- the router-walking logic itself may be broken`);

    const unprotected = routes.filter((r) => !r.protected);
    assert.deepEqual(unprotected, [], `every /internal/* route must have a requireCaller() check; found ${unprotected.length} without one`);
});

test("sanity: the walker actually distinguishes protected from unprotected -- proven against a deliberately-broken fixture app", () => {
    const express = require("express");
    const { requireCaller } = require("../../src/middleware/requireCaller.middleware");

    const fixture = express();
    const guarded = express.Router();
    guarded.get("/", (req, res) => res.end());
    fixture.use("/internal/guarded", requireCaller("bff"), guarded);

    const unguarded = express.Router();
    unguarded.get("/", (req, res) => res.end());
    fixture.use("/internal/unguarded", unguarded); // deliberately missing requireCaller

    const found = findInternalRoutes(fixture);
    assert.equal(found.length, 2);
    assert.equal(found.filter((r) => r.protected).length, 1, "exactly one of the two fixture routes should read as protected");
    assert.equal(found.filter((r) => !r.protected).length, 1, "exactly one of the two fixture routes should read as UNPROTECTED -- proving the walker would have caught a real regression");
});
