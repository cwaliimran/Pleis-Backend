const { attachRedisAdapter } = require("./socketRedisAdapter");
const { orderSocketHandler } = require("./orders/orderSocketHandler");
const { menuItemSocketHandler } = require("./menuItems/menuItemSocketHandler");
const { adminLogsSocketHandler } = require("./adminLogs/adminLogsSocketHandler");

function initializeSockets(io) {
  attachRedisAdapter(io);

  orderSocketHandler(io.of("/staff/orders"), "staff");
  orderSocketHandler(io.of("/admin/orders"), "admin");
  orderSocketHandler(io.of("/organizer/orders"), "organizer");
  orderSocketHandler(io.of("/user/orders"), "user");

  // Reservations: same rooms (user:{id} / org:{id}) and handshake as orders.
  orderSocketHandler(io.of("/staff/reservations"), "staff");
  orderSocketHandler(io.of("/admin/reservations"), "admin");
  orderSocketHandler(io.of("/organizer/reservations"), "organizer");
  orderSocketHandler(io.of("/user/reservations"), "user");

  menuItemSocketHandler(io.of("/user/menu"));
  menuItemSocketHandler(io.of("/staff/menu"));
  menuItemSocketHandler(io.of("/admin/menu"));
  menuItemSocketHandler(io.of("/organizer/menu"));

  adminLogsSocketHandler(io.of("/admin/logs"));

  console.log("🚀 Order sockets initialized");
}


module.exports = { initializeSockets };
