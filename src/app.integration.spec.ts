import * as grpc from '@grpc/grpc-js';
import { status } from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { RpcException } from '@nestjs/microservices';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  MongoDBContainer,
  type StartedMongoDBContainer,
} from '@testcontainers/mongodb';
import {
  RabbitMQContainer,
  type StartedRabbitMQContainer,
} from '@testcontainers/rabbitmq';
import * as amqplib from 'amqplib';
import { AppModule } from './app.module';
import { Database } from './database/database.module';
import { BALANCES_PROTO, PROTO_LOADER_OPTIONS } from './grpc-options';
import { GroupsController } from './groups/groups.controller';
import { HealthController } from './health/health.controller';

// Todo groups-service con un MongoDB y un RabbitMQ reales (Testcontainers, necesita
// Docker) y un balances-service falso por gRPC que responde los saldos que se le digan.
jest.setTimeout(180_000);

const balances = new Map<string, number>(); // "grupo:usuario" -> saldo
const unavailableGroups = new Set<string>();
let paymentCalls = 0;

function startFakeBalances(): Promise<{ server: grpc.Server; port: number }> {
  const definition = protoLoader.loadSync(BALANCES_PROTO, PROTO_LOADER_OPTIONS);
  const pkg = grpc.loadPackageDefinition(definition) as unknown as {
    balances: { BalancesService: { service: grpc.ServiceDefinition } };
  };
  const server = new grpc.Server();
  server.addService(pkg.balances.BalancesService.service, {
    GetMemberBalance: (
      call: grpc.ServerUnaryCall<
        { group_id: string; user_id: string },
        unknown
      >,
      callback: grpc.sendUnaryData<unknown>,
    ) => {
      const { group_id, user_id } = call.request;
      if (unavailableGroups.has(group_id)) {
        callback({ code: status.UNAVAILABLE, details: 'caído' });
        return;
      }
      callback(null, {
        user_id,
        net: balances.get(`${group_id}:${user_id}`) ?? 0,
      });
    },
    RegisterPayment: (
      _call: grpc.ServerUnaryCall<unknown, unknown>,
      callback: grpc.sendUnaryData<unknown>,
    ) => {
      paymentCalls += 1;
      // La primera vez falla, para probar que los datos de ejemplo se reintentan
      if (paymentCalls === 1) {
        callback({ code: status.UNAVAILABLE, details: 'todavía no' });
        return;
      }
      callback(null, { id: `p-${paymentCalls}` });
    },
  });
  return new Promise((resolve, reject) =>
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (err, port) => (err ? reject(err) : resolve({ server, port })),
    ),
  );
}

async function rpcError(
  promise: Promise<unknown>,
): Promise<{ code: number; message: string }> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof RpcException) {
      return err.getError() as { code: number; message: string };
    }
    throw err;
  }
  throw new Error('Se esperaba un error');
}

async function waitFor<T>(what: string, check: () => Promise<T | undefined>) {
  for (let i = 0; i < 300; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`No se cumplió a tiempo: ${what}`);
}

describe('groups-service (integración)', () => {
  let mongo: StartedMongoDBContainer;
  let rabbit: StartedRabbitMQContainer;
  let fakeBalances: grpc.Server;
  let moduleRef: TestingModule;
  let api: GroupsController;
  let db: Database;
  let rabbitConn: amqplib.ChannelModel;
  let channel: amqplib.Channel;

  beforeAll(async () => {
    [mongo, rabbit] = await Promise.all([
      new MongoDBContainer('mongo:8').start(),
      new RabbitMQContainer('rabbitmq:4-management').start(),
    ]);
    const fake = await startFakeBalances();
    fakeBalances = fake.server;

    process.env.MONGO_URL = `${mongo.getConnectionString()}/?directConnection=true`;
    process.env.MONGO_DB = 'groups_test';
    process.env.RABBITMQ_URL = rabbit.getAmqpUrl();
    process.env.BALANCES_GRPC_URL = `127.0.0.1:${fake.port}`;
    process.env.SEED_DEMO = 'true';

    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    await moduleRef.init();
    api = moduleRef.get(GroupsController);
    db = moduleRef.get(Database);

    rabbitConn = await amqplib.connect(rabbit.getAmqpUrl());
    channel = await rabbitConn.createChannel();

    // Los datos de ejemplo se cargan en segundo plano (el pago se reintenta)
    await waitFor('los datos de ejemplo', async () => {
      const state = await db.db
        .collection('seed_state')
        .findOne({ _id: 'demo' as never });
      return state?.payment_done === true;
    });
  });

  afterAll(async () => {
    await rabbitConn?.close();
    await moduleRef?.close();
    fakeBalances?.forceShutdown();
    await Promise.all([mongo?.stop(), rabbit?.stop()]);
  });

  async function nextEvent(queue: string) {
    const message = await waitFor(`un mensaje en ${queue}`, async () => {
      const msg = await channel.get(queue, { noAck: true });
      return msg || undefined;
    });
    return JSON.parse(message.content.toString()) as {
      type: string;
      group_id: string;
      data: Record<string, unknown>;
    };
  }

  describe('datos de ejemplo', () => {
    it('crea los usuarios, los grupos y los gastos, y registra el pago después de reintentar', async () => {
      const { groups } = await api.listGroupsForUser({ user_id: 'u-martin' });
      expect(groups.map((g) => g.id)).toEqual([
        'g-depto',
        'g-proyecto',
        'g-paseo',
      ]);

      const { expenses } = await api.listExpenses({
        group_id: 'g-depto',
        requester_id: 'u-martin',
      });
      expect(expenses.map((e) => e.description)).toEqual([
        'Gas',
        'Internet noviembre',
        'Mercadería y útiles de aseo',
      ]);
      expect(paymentCalls).toBe(2);
    });
  });

  describe('usuarios', () => {
    it('registra, inicia sesión y busca usuarios', async () => {
      const user = await api.registerUser({
        name: 'Ana',
        email: 'Ana@Correo.cl',
        password: 'clave-segura',
      });
      expect(user).toMatchObject({ name: 'Ana', email: 'ana@correo.cl' });

      await expect(
        api.verifyCredentials({
          email: 'ana@correo.cl',
          password: 'clave-segura',
        }),
      ).resolves.toMatchObject({ id: user.id });
      await expect(api.getUser({ user_id: user.id })).resolves.toMatchObject({
        name: 'Ana',
      });
    });

    it('rechaza correos repetidos, datos inválidos y credenciales incorrectas', async () => {
      expect(
        (
          await rpcError(
            api.registerUser({
              name: 'Otra',
              email: 'martin@quadracount.dev',
              password: 'clave-segura',
            }),
          )
        ).code,
      ).toBe(status.ALREADY_EXISTS);
      expect(
        (
          await rpcError(
            api.registerUser({ name: '', email: 'x', password: '1' }),
          )
        ).code,
      ).toBe(status.INVALID_ARGUMENT);

      const wrongPassword = await rpcError(
        api.verifyCredentials({
          email: 'martin@quadracount.dev',
          password: 'mala',
        }),
      );
      const unknownEmail = await rpcError(
        api.verifyCredentials({
          email: 'nadie@correo.cl',
          password: 'quadra123',
        }),
      );
      expect(wrongPassword.code).toBe(status.UNAUTHENTICATED);
      // Mismo mensaje en los dos casos, para no revelar qué correos existen
      expect(unknownEmail.message).toBe(wrongPassword.message);

      expect(
        (await rpcError(api.getUser({ user_id: 'u-no-existe' }))).code,
      ).toBe(status.NOT_FOUND);
    });
  });

  describe('grupos y miembros', () => {
    it('crea un grupo, agrega y quita miembros, y publica los eventos', async () => {
      await channel.purgeQueue('activity.events');

      const group = await api.createGroup({
        name: '  Viaje a Pucón ',
        requester_id: 'u-martin',
      });
      expect(group.name).toBe('Viaje a Pucón');
      expect(group.members).toEqual([{ user_id: 'u-martin', name: 'Martín' }]);
      expect(await nextEvent('activity.events')).toMatchObject({
        type: 'miembro.agregado',
        group_id: group.id,
      });

      const withCamila = await api.addMember({
        group_id: group.id,
        email: 'camila@quadracount.dev',
        requester_id: 'u-martin',
      });
      expect(withCamila.members).toHaveLength(2);

      const removed = await api.removeMember({
        group_id: group.id,
        user_id: 'u-camila',
        requester_id: 'u-martin',
      });
      expect(removed.members).toEqual([
        { user_id: 'u-martin', name: 'Martín' },
      ]);

      // El grupo no puede quedar vacío
      expect(
        (
          await rpcError(
            api.removeMember({
              group_id: group.id,
              user_id: 'u-martin',
              requester_id: 'u-martin',
            }),
          )
        ).code,
      ).toBe(status.FAILED_PRECONDITION);
    });

    it('verifica que quien pide sea miembro', async () => {
      expect(
        (
          await rpcError(
            api.getGroup({ group_id: 'g-depto', requester_id: 'u-valentina' }),
          )
        ).code,
      ).toBe(status.PERMISSION_DENIED);
      expect(
        (
          await rpcError(
            api.getGroup({ group_id: 'g-no-existe', requester_id: 'u-martin' }),
          )
        ).code,
      ).toBe(status.NOT_FOUND);
      expect(
        (
          await rpcError(
            api.getGroup({ group_id: '', requester_id: 'u-martin' }),
          )
        ).code,
      ).toBe(status.INVALID_ARGUMENT);
      expect(
        (
          await rpcError(
            api.getGroup({ group_id: 'g-depto', requester_id: '' }),
          )
        ).code,
      ).toBe(status.UNAUTHENTICATED);
      await expect(
        api.getGroup({ group_id: 'g-depto', requester_id: 'u-diego' }),
      ).resolves.toMatchObject({
        name: 'Depto Los Carrera 1450',
      });
    });

    it('rechaza nombres vacíos, correos desconocidos y miembros repetidos', async () => {
      expect(
        (
          await rpcError(
            api.createGroup({ name: '   ', requester_id: 'u-martin' }),
          )
        ).code,
      ).toBe(status.INVALID_ARGUMENT);
      expect(
        (
          await rpcError(
            api.addMember({
              group_id: 'g-depto',
              email: 'nadie@correo.cl',
              requester_id: 'u-martin',
            }),
          )
        ).code,
      ).toBe(status.NOT_FOUND);
      expect(
        (
          await rpcError(
            api.addMember({
              group_id: 'g-depto',
              email: 'diego@quadracount.dev',
              requester_id: 'u-martin',
            }),
          )
        ).code,
      ).toBe(status.ALREADY_EXISTS);
      expect(
        (
          await rpcError(
            api.removeMember({
              group_id: 'g-depto',
              user_id: 'u-tomas',
              requester_id: 'u-martin',
            }),
          )
        ).code,
      ).toBe(status.NOT_FOUND);
    });

    it('no quita a nadie con saldo pendiente (lo pregunta a balances-service por gRPC)', async () => {
      balances.set('g-depto:u-diego', -8000);
      balances.set('g-depto:u-camila', 1000);

      const debt = await rpcError(
        api.removeMember({
          group_id: 'g-depto',
          user_id: 'u-diego',
          requester_id: 'u-martin',
        }),
      );
      expect(debt.code).toBe(status.FAILED_PRECONDITION);
      expect(debt.message).toContain('debe $8.000');

      const credit = await rpcError(
        api.removeMember({
          group_id: 'g-depto',
          user_id: 'u-camila',
          requester_id: 'u-martin',
        }),
      );
      expect(credit.message).toContain('tiene $1.000 a favor');
    });

    it('si balances-service no responde, avisa en vez de quitar al miembro', async () => {
      unavailableGroups.add('g-proyecto');
      const err = await rpcError(
        api.removeMember({
          group_id: 'g-proyecto',
          user_id: 'u-tomas',
          requester_id: 'u-martin',
        }),
      );
      expect(err.code).toBe(status.UNAVAILABLE);
    });
  });

  describe('gastos', () => {
    it('guarda el gasto y publica gasto.creado con el nombre de quien pagó', async () => {
      await channel.purgeQueue('balances.events');

      const expense = await api.createExpense({
        group_id: 'g-depto',
        description: 'Pizza',
        amount: 10000,
        paid_by: 'u-sofia',
        shares: [
          { user_id: 'u-martin', amount: 2500 },
          { user_id: 'u-camila', amount: 2500 },
          { user_id: 'u-sofia', amount: 2500 },
          { user_id: 'u-diego', amount: 2500 },
        ],
        source: 'MANUAL',
        requester_id: 'u-martin',
      });
      expect(expense).toMatchObject({
        amount: 10000,
        paid_by: 'u-sofia',
        source: 'MANUAL',
      });

      const event = await nextEvent('balances.events');
      expect(event).toMatchObject({
        type: 'gasto.creado',
        group_id: 'g-depto',
      });
      expect(event.data).toMatchObject({
        expense_id: expense.id,
        paid_by_name: 'Sofía',
      });

      const { expenses } = await api.listExpenses({
        group_id: 'g-depto',
        requester_id: 'u-martin',
      });
      expect(expenses[0].id).toBe(expense.id); // el más reciente primero
    });

    it('rechaza un gasto cuyas partes no suman el total', async () => {
      const err = await rpcError(
        api.createExpense({
          group_id: 'g-depto',
          description: 'Mal dividido',
          amount: 10000,
          paid_by: 'u-sofia',
          shares: [{ user_id: 'u-martin', amount: 1 }],
          source: 'MANUAL',
          requester_id: 'u-martin',
        }),
      );
      expect(err.code).toBe(status.INVALID_ARGUMENT);
    });
  });

  it('responde el health check para los probes de Kubernetes', () => {
    expect(moduleRef.get(HealthController).check()).toEqual({
      status: 'SERVING',
    });
  });
});
