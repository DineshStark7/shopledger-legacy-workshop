// Run from the repository root with node --test.
var assert = require('node:assert/strict');
var test = require('node:test');
var router = require('../routes/orders');
var store = require('../lib/store');
var pricing = require('../lib/pricing');
var invoice = require('../lib/invoice');

function placeOrder(t, products, body) {
  var db = {
    nextOrderId: 1,
    products: products.map(function (product) {
      return { stock: 10, ...product };
    }),
    orders: [],
    customers: [{ id: 1, name: 'Test customer' }],
    auditLog: []
  };
  t.mock.method(store, 'read', function () { return db; });
  var write = t.mock.method(store, 'write', function (saved) {
    assert.equal(saved, db);
  });

  var route = router.stack.find(function (layer) {
    return layer.route.path === '/orders' && layer.route.methods.post;
  }).route;
  var response = {
    status: function (code) {
      this.statusCode = code;
      return this;
    },
    json: function (order) {
      this.body = order;
    }
  };
  route.stack[0].handle({ body: body }, response);

  assert.equal(response.statusCode, 201);
  assert.deepEqual(db.orders, [response.body]);
  assert.equal(write.mock.callCount(), 1);
  return { order: response.body, customer: db.customers[0] };
}

test('invoice agrees with a full-price order at the default GST rate', function (t) {
  var result = placeOrder(t, [{ id: 1, name: 'Generic item', price: 100 }], {
    items: [{ id: 1, qty: 2 }]
  });
  var figures = invoice.computeInvoiceFigures(result.order);

  assert.equal(result.order.total, 236);
  assert.equal(figures.tax, 36);
  assert.equal(figures.cgst, 18);
  assert.equal(figures.sgst, 18);
  assert.equal(figures.total, 236);
  assert.doesNotMatch(invoice.render(result.order), /Accountant Reconciliation Notice/);
});

test('invoice matches the khata charge and GST breakdown for a mixed-HSN order with a capped coupon', function (t) {
  var result = placeOrder(t, [
    { id: 1, name: 'Rice', hsn: '1006', price: 1000 },
    { id: 2, name: 'Ghee', hsn: '0405', price: 1000 }
  ], {
    items: [{ id: 1, qty: 1 }, { id: 2, qty: 1 }],
    coupon: ' save10 ',
    paymentMode: 'khata',
    customerId: 1
  });
  var order = result.order;
  var billed = pricing.computeTotals(order.items, order.coupon);
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(order.coupon, 'SAVE10');
  assert.equal(order.subtotal, 2000);
  assert.equal(order.discount, 150);
  assert.equal(order.tax, 157.25);
  assert.equal(order.total, 2007.25);
  assert.equal(result.customer.totalBilled, 2007.25);
  assert.deepEqual(billed.lines.map(function (line) {
    return [line.gstPercent, line.discount, line.tax];
  }), [[5, 75, 46.25], [12, 75, 111]]);
  assert.deepEqual([billed.cgst, billed.sgst], [78.63, 78.62]);

  assert.equal(figures.total, order.total);
  assert.equal(figures.discount, 150);
  assert.equal(figures.tax, 157.25);
  assert.deepEqual([figures.cgst, figures.sgst], [78.63, 78.62]);
  assert.deepEqual(figures.rows.map(function (row) {
    return [row.hsn, row.gstPercent, row.lineTax];
  }), [['1006', 5, 46.25], ['0405', 12, 111]]);
  var html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.match(html, /Total GST\)<\/td><td class="r">₹157\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('invoice rounds GST per line to match the billed total', function (t) {
  var result = placeOrder(t, [
    { id: 1, name: 'Item A', price: 0.03 },
    { id: 2, name: 'Item B', price: 0.03 }
  ], { items: [{ id: 1, qty: 1 }, { id: 2, qty: 1 }] });
  var figures = invoice.computeInvoiceFigures(result.order);

  assert.equal(result.order.tax, 0.02);
  assert.equal(result.order.total, 0.08);
  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.equal(figures.tax, 0.02);
  assert.deepEqual([figures.cgst, figures.sgst], [0.01, 0.01]);
  assert.equal(figures.total, 0.08);
  assert.doesNotMatch(invoice.render(result.order), /Accountant Reconciliation Notice/);
});

test('invoice preserves fractional and zero GST rates on stored order lines', function () {
  var items = [
    { name: 'Fractional rate', price: 100, qty: 1, gstRate: 0.05 },
    { name: 'Zero rate', price: 100, qty: 1, gstRate: 0 }
  ];
  var billed = pricing.computeTotals(items, '');
  var figures = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(billed.lines.map(function (line) {
    return [line.gstPercent, line.tax];
  }), [[5, 5], [0, 0]]);
  assert.equal(billed.total, 205);
  assert.deepEqual(figures.rows.map(function (row) {
    return [row.gstPercent, row.lineTax];
  }), [[5, 5], [0, 0]]);
  assert.equal(figures.total, 205);
});

test('invoice preserves a matching pre-HSN charge on a historical order', function () {
  var order = {
    items: [{ name: 'Rice', hsn: '1006', price: 100, qty: 1 }],
    subtotal: 100,
    discount: 0,
    tax: 18,
    total: 118
  };
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(figures.total, 118);
  assert.equal(figures.tax, 18);
  assert.equal(figures.rows[0].gstPercent, 18);
  assert.equal(figures.rows[0].lineTax, 18);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});
