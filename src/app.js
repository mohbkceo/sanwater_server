const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const cookieParser = require('cookie-parser');
dotenv.config(); 
const app = express();
const { logTrafic } = require('./config/data_controle');
const corsOptions = require('./config/corsHandler');





app.set('trust proxy', process.env.TRUST_PROXY || 'loopback')
app.use(cookieParser())
app.use(cors(corsOptions));
// A complete commune catalog exceeds the standard 100 KB JSON limit.
app.use('/shipping/admin/bulk', express.json({ limit: '1mb' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));


app.use(logTrafic);
app.use('/analytics', require('./routes/analytics.routes'))
app.use('/user', require('./routes/user.routes'))
app.use('/products', require('./routes/product.routes'));
app.use('/families', require('./routes/family.routes'));
app.use('/content', require('./routes/content.routes'))
app.use('/news', require('./routes/news.routes'))
app.use('/quotations', require('./routes/quotation.routes'))
app.use('/shipping', require('./routes/shipping.routes'))
app.use('/leads', require('./routes/lead.routes'))
app.use('/ecommerce', require('./routes/ecommerce.routes'))
app.get('/', (_, res) => {
    res.send('built with love, by www.logixdz.com developers Coperation!');
})
app.use(require('./middlewares/notFound'))

// Global error handler: ensures thrown CostumeExceptions (e.g. permission errors)
// are returned with their proper status codes instead of crashing the process.
const errorHandler = require('./utils/error.middleware');
app.use((err, req, res, next) => {
    errorHandler(res, err);
});

module.exports = app;
