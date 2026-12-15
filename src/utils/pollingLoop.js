// Non-overlapping polling loop (setTimeout chain, never setInterval) used by
// the outbox publisher and, later, reconciliation. onTick runs to completion
// before the next delay is scheduled; errors are logged and never kill the
// loop.
const createPollingLoop = ({ name, intervalMs, logger, onTick }) => {
    let timer = null;
    let running = false;
    let stopped = true;
    let ticks = 0;
    let current = null;

    const schedule = () => {
        if (stopped) return;
        timer = setTimeout(run, intervalMs);
    };

    const run = async () => {
        if (stopped || running) return;
        running = true;
        ticks += 1;
        current = (async () => {
            try {
                const result = await onTick();
                logger.debug("loop.tick", { loop: name, tick: ticks, result });
            } catch (error) {
                logger.error("loop.tick-failed", { loop: name, tick: ticks, error });
            }
        })();
        await current;
        running = false;
        current = null;
        schedule();
    };

    return {
        start: () => {
            if (!stopped) return;
            stopped = false;
            logger.info("loop.start", { loop: name, intervalMs });
            timer = setTimeout(run, 0);
        },
        stop: async () => {
            if (stopped) return;
            stopped = true;
            if (timer) clearTimeout(timer);
            timer = null;
            if (current) await current;
            logger.info("loop.stop", { loop: name, ticks });
        },
        isRunning: () => !stopped,
        tickCount: () => ticks,
    };
};

module.exports = { createPollingLoop };
