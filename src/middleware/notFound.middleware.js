const { AppError } = require("../errors/AppError");

const notFound = () => (req, res, next) => next(AppError.notFound("Route not found"));

module.exports = { notFound };
