const express = require('express')
const security = require('./security')
const { getAddress } = require('./address')

const app = express()
app.get('/api/address', security.appendUserId(), getAddress())

app.listen(3000)
