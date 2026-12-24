const { executeQuery } = require('../utils/pool');
class UsersModel {
    findUserById(parameter) {
        return new Promise((resolve, reject) => {
            let query = "SELECT * FROM users WHERE id =" + parameter[0] + ";"
            executeQuery(query).then((result) => resolve(result)).catch(reject);
        });
    }
}
module.exports = UsersModel;
