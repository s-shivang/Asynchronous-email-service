const createInternalAttachmentController = ({ services }) => {
    const getRetentionStatus = async (req, res) => {
        const data = await services.attachmentAdmin.getRetentionStatus({
            storageObjectId: req.params.storageObjectId,
            storageProvider: typeof req.query.storage_provider === "string" ? req.query.storage_provider : undefined,
        });
        return res.status(200).json({ success: true, data });
    };

    return { getRetentionStatus };
};

module.exports = { createInternalAttachmentController };
