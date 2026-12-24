import express from 'express';
import { findVoucher } from './src/voucher.js';
import { writeDown } from './src/books.js';

const app = express();
app.get('/api/voucher', findVoucher);
app.post('/api/paid', express.json(), writeDown);
app.use('/src', express.static('src'));
app.use(express.static('public'));
app.listen(process.env.PORT ?? 3000);
