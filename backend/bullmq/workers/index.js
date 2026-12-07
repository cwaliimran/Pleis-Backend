const activeMenuWorker = require("./activeMenuWorker");
const fiscalDocumentsWorker = require("./fiscalDocumentsWorker");
const eventCancelRefundsWorker = require("./eventCancelRefundsWorker");

const workers = [
  activeMenuWorker,
  fiscalDocumentsWorker,
  eventCancelRefundsWorker,
];

module.exports = workers;
