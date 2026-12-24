const { Address } = require('./models')

module.exports.getAddress = function getAddress () {
  return async (req, res) => {
    const rows = await Address.findAll({ where: { UserId: req.body.UserId } })
    res.status(200).json(rows)
  }
}
