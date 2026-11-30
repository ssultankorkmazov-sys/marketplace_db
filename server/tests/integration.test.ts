import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createApp } from '../src/app.js';
import { createPool } from '../src/db.js';
import { validateTestDatabaseUrl } from '../src/testDatabaseConfig.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const verifiedDatabase = databaseUrl === undefined ? null : validateTestDatabaseUrl(databaseUrl);
const integration = verifiedDatabase ? describe : describe.skip;
let pool: ReturnType<typeof createPool>;

integration('PostgreSQL catalog integration (TEST_DATABASE_URL only)', () => {
  beforeAll(async () => {
    pool = createPool({ databaseUrl: verifiedDatabase!.connectionString });
    await pool.query('SELECT 1 FROM categories LIMIT 1');
  });
  afterAll(async () => { await pool?.end(); });

  it('executes real SQL and returns the imported catalog', async () => {
    const response = await request(createApp(pool)).get('/api/v1/products?page=1&pageSize=5&sortBy=price');
    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(5);
    expect(response.body.total).toBe(50);
    expect(response.body.items[0].price).toBeLessThanOrEqual(response.body.items[4].price);
  });

  it('reports the actual database context and public product count through readiness diagnostics', async () => {
    const response = await request(createApp(pool)).get('/api/health/ready');
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      current_database: decodeURIComponent(new URL(databaseUrl!).pathname.slice(1)),
      current_schema: 'public',
      products_relation: 'products',
      products_count: 50,
    });
    expect(typeof response.body.current_user).toBe('string');
    expect(response.body).toMatchObject({ status: 'ready', anomaly_schema_ready: true, missing_anomaly_objects: [] });
    expect(Object.keys(response.body).sort()).toEqual([
      'anomaly_schema_ready', 'current_database', 'current_schema', 'current_user', 'missing_anomaly_objects', 'products_count', 'products_relation', 'status',
    ]);
  });

  it('serves product and category routes when the PostgreSQL search_path excludes public', async () => {
    const isolatedPool = new Pool({ connectionString: databaseUrl!, options: '-c search_path=pg_catalog' });
    try {
      const app = createApp(isolatedPool);
      const [products, categories, category, categoryProducts, product] = await Promise.all([
        request(app).get('/api/v1/products?page=1&pageSize=10'),
        request(app).get('/api/v1/categories'),
        request(app).get('/api/v1/categories/1'),
        request(app).get('/api/v1/categories/1/products?page=1&pageSize=10'),
        request(app).get('/api/v1/products/1'),
      ]);
      expect(products.status).toBe(200);
      expect(products.body.total).toBe(50);
      expect(categories.status).toBe(200);
      expect(categories.body).toHaveLength(50);
      expect(category.status).toBe(200);
      expect(categoryProducts.status).toBe(200);
      expect(product.status).toBe(200);
    } finally {
      await isolatedPool.end();
    }
  });
});

type Agent = ReturnType<typeof request.agent>;
type TestAccount = { agent: Agent; userId: number; email: string };

integration('PostgreSQL auth, orders, transactions and admin integration (TEST_DATABASE_URL only)', () => {
  let buyer: TestAccount;
  let otherBuyer: TestAccount;
  let administrator: TestAccount;
  let productId: number;
  let orderIds: number[] = [];
  let adminProductId: number | undefined;
  const app = () => createApp(pool);
  const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  let phoneCounter = 0;

  async function register(label: string): Promise<TestAccount> {
    const email = `marketkz_${label}_${unique}@example.test`;
    const agent = request.agent(app());
    const response = await agent.post('/api/v1/auth/register').send({
      name: `Integration ${label}`, email, phone: `+770${String(Date.now()).slice(-7)}${String(++phoneCounter).padStart(2, '0')}`,
      address: 'Test address', password: 'integration-password-123',
    });
    expect(response.status).toBe(201);
    return { agent, userId: response.body.user.user_id, email };
  }

  beforeAll(async () => {
    pool = createPool({ databaseUrl: verifiedDatabase!.connectionString });
    await pool.query('SELECT 1 FROM categories LIMIT 1');
    await pool.query('SELECT password_hash, role FROM users LIMIT 1');
    const products = await pool.query<{ product_id: number }>(
      `INSERT INTO products (name, description, price, stock_quantity, category_id)
       VALUES ($1, 'Integration test product', 17.25, 2, 1) RETURNING product_id`,
      [`Integration product ${unique}`],
    );
    productId = products.rows[0].product_id;
    buyer = await register('buyer');
    otherBuyer = await register('other');
    administrator = await register('admin');
    await pool.query('UPDATE users SET role=$1 WHERE user_id=$2', ['admin', administrator.userId]);
  });

  afterAll(async () => {
    if (pool) {
      if (orderIds.length) {
        await pool.query('DELETE FROM payments WHERE order_id = ANY($1::int[])', [orderIds]);
        await pool.query('DELETE FROM order_items WHERE order_id = ANY($1::int[])', [orderIds]);
        await pool.query('DELETE FROM orders WHERE order_id = ANY($1::int[])', [orderIds]);
      }
      if (adminProductId) await pool.query('DELETE FROM products WHERE product_id=$1', [adminProductId]);
      if (productId) await pool.query('DELETE FROM products WHERE product_id=$1', [productId]);
      for (const account of [buyer, otherBuyer, administrator]) {
        if (account?.userId) await pool.query('DELETE FROM users WHERE user_id=$1', [account.userId]);
      }
      await pool.end();
    }
  });

  it('requires sessions, recalculates order prices, writes atomically, and scopes order access to its owner', async () => {
    expect((await request(app()).get('/api/v1/orders')).status).toBe(401);
    const created = await buyer.agent.post('/api/v1/orders').send({
      items: [{ product_id: productId, quantity: 1, unit_price: 0 }], total_amount: 0,
      shipping: { name: 'Integration Buyer', phone: '+77000000001', city: 'Almaty', address: 'Test 1' }, paymentMethod: 'kaspi',
    });
    expect(created.status).toBe(201);
    expect(created.body.order).toMatchObject({ total_amount: 17.25, status: 'Processing' });
    const orderId = created.body.order.order_id as number;
    orderIds.push(orderId);
    const dbOrder = await pool.query('SELECT total_amount::float8 AS total, status FROM orders WHERE order_id=$1', [orderId]);
    expect(dbOrder.rows[0]).toMatchObject({ total: 17.25, status: 'Processing' });
    expect((await pool.query('SELECT stock_quantity FROM products WHERE product_id=$1', [productId])).rows[0].stock_quantity).toBe(1);
    const history = await buyer.agent.get('/api/v1/orders');
    expect(history.status).toBe(200);
    expect(history.body.orders.some((order: { order_id: number }) => order.order_id === orderId)).toBe(true);
    expect((await otherBuyer.agent.get(`/api/v1/orders/${orderId}`)).status).toBe(404);
    expect((await buyer.agent.get(`/api/v1/orders/${orderId}`)).status).toBe(200);
  });

  it('rejects insufficient stock and invalid quantities without persisting an order or changing stock', async () => {
    const before = await pool.query('SELECT stock_quantity FROM products WHERE product_id=$1', [productId]);
    const payload = { items: [{ product_id: productId, quantity: 2 }], shipping: { name: 'Buyer', phone: '+77000000001', city: 'Almaty', address: 'Test 1' }, paymentMethod: 'cash' };
    const shortage = await buyer.agent.post('/api/v1/orders').send(payload);
    expect(shortage.status).toBe(409);
    const invalid = await buyer.agent.post('/api/v1/orders').send({ ...payload, items: [{ product_id: productId, quantity: 0 }] });
    expect(invalid.status).toBe(400);
    expect((await pool.query('SELECT stock_quantity FROM products WHERE product_id=$1', [productId])).rows[0].stock_quantity).toBe(before.rows[0].stock_quantity);
    const leaked = await pool.query('SELECT COUNT(*)::int AS count FROM orders WHERE user_id=$1 AND order_date > NOW() - INTERVAL \'2 minutes\'', [buyer.userId]);
    expect(leaked.rows[0].count).toBe(orderIds.length);
  });

  it('restores stock exactly once when a Processing order is cancelled and blocks invalid terminal transitions', async () => {
    const stockBefore = Number((await pool.query('SELECT stock_quantity FROM products WHERE product_id=$1', [productId])).rows[0].stock_quantity);
    const payload = {
      items: [{ product_id: productId, quantity: 1 }],
      shipping: { name: 'Buyer', phone: '+77000000001', city: 'Almaty', address: 'Test 1' }, paymentMethod: 'cash',
    };
    const created = await buyer.agent.post('/api/v1/orders').send(payload);
    expect(created.status).toBe(201);
    const cancellableId = created.body.order.order_id as number;
    orderIds.push(cancellableId);
    expect(Number((await pool.query('SELECT stock_quantity FROM products WHERE product_id=$1', [productId])).rows[0].stock_quantity)).toBe(stockBefore - 1);

    const cancelled = await administrator.agent.patch(`/api/v1/admin/orders/${cancellableId}/status`).send({ status: 'Cancelled' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.order.status).toBe('Cancelled');
    expect(Number((await pool.query('SELECT stock_quantity FROM products WHERE product_id=$1', [productId])).rows[0].stock_quantity)).toBe(stockBefore);
    expect((await administrator.agent.patch(`/api/v1/admin/orders/${cancellableId}/status`).send({ status: 'Cancelled' })).status).toBe(200);
    expect((await administrator.agent.patch(`/api/v1/admin/orders/${cancellableId}/status`).send({ status: 'Processing' })).status).toBe(409);
    expect(Number((await pool.query('SELECT stock_quantity FROM products WHERE product_id=$1', [productId])).rows[0].stock_quantity)).toBe(stockBefore);

    const shippedOrder = await buyer.agent.post('/api/v1/orders').send(payload);
    expect(shippedOrder.status).toBe(201);
    const shippedId = shippedOrder.body.order.order_id as number;
    orderIds.push(shippedId);
    expect((await administrator.agent.patch(`/api/v1/admin/orders/${shippedId}/status`).send({ status: 'Shipped' })).status).toBe(200);
    expect((await administrator.agent.patch(`/api/v1/admin/orders/${shippedId}/status`).send({ status: 'Cancelled' })).status).toBe(409);
    expect((await administrator.agent.patch(`/api/v1/admin/orders/${shippedId}/status`).send({ status: 'Delivered' })).status).toBe(200);
  });

  it('denies admin endpoints to guests and ordinary users, while an administrator can manage products and view orders', async () => {
    expect((await request(app()).get('/api/v1/admin/orders')).status).toBe(401);
    expect((await buyer.agent.get('/api/v1/admin/products')).status).toBe(403);
    expect((await administrator.agent.get('/api/v1/admin/orders')).status).toBe(200);
    const created = await administrator.agent.post('/api/v1/admin/products').send({ name: `Admin product ${unique}`, description: 'Test', price: 22.5, stock_quantity: 3, category_id: 1 });
    expect(created.status).toBe(201);
    adminProductId = created.body.product.product_id;
    const updated = await administrator.agent.patch(`/api/v1/admin/products/${adminProductId}`).send({ name: `Updated admin product ${unique}`, description: 'Updated', price: 24.5, stock_quantity: 4, category_id: 1 });
    expect(updated.status).toBe(200);
    expect(updated.body.product.price).toBe(24.5);
    expect((await administrator.agent.delete(`/api/v1/admin/products/${adminProductId}`)).status).toBe(204);
    adminProductId = undefined;
  });
});
