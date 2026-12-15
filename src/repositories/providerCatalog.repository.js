// email_provider_catalog: global, not tenant-owned. Read-mostly; Phase 4
// ships exactly one seeded row (smtp). No write API is exposed in Phase 4
// (spec §67 excludes provider-catalog administration).
const COLUMNS = `id, provider_code, display_name, provider_type, capabilities, active, created_at, updated_at`;

const findByCode = async (db, { providerCode }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_provider_catalog WHERE provider_code = $1`, [providerCode]);
    return result.rows[0] || null;
};

const findById = async (db, { id }) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_provider_catalog WHERE id = $1`, [id]);
    return result.rows[0] || null;
};

const listActive = async (db) => {
    const result = await db.query(`SELECT ${COLUMNS} FROM email_provider_catalog WHERE active = true ORDER BY provider_code`);
    return result.rows;
};

module.exports = { findByCode, findById, listActive };
