const UsersModel = require('../model/users');
const usersModel = new UsersModel();
module.exports = (app) => {
    app.get('/users/:id', (req, res) => usersModel.findUserById([req.params.id]).then(u => res.json(u)));
};
