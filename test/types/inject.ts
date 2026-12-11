import express, {
  type Application,
  type Express,
  type InjectOptions,
  type InjectResponse,
  type NextFunction,
  type Request,
  type Response,
} from 'express-rs'

const app = express()
const asExpress: Express = app
const asApp: Application = app
void [asExpress, asApp]

app.use(express.json())

app.post('/users/:id', (req: Request<{ id: string }>, res: Response) => {
  res.status(201).json({ id: req.params.id, body: req.body })
})

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err.message })
})

async function run(): Promise<void> {
  const getRes: InjectResponse = await app.inject('/users/1')
  const getCode: number = getRes.statusCode
  const getBody: string = getRes.body
  const getPayload: string = getRes.payload
  const getRaw: Buffer = getRes.rawPayload
  const getHeader: string | string[] | number | undefined = getRes.headers['content-type']

  const opts: InjectOptions = {
    method: 'POST',
    url: '/users/7',
    headers: { 'x-test': '1' },
    query: { q: 'ok' },
    payload: { name: 'Ada' },
  }
  const postRes = await asApp.inject(opts)
  const parsed = postRes.json<{ id: string; body: { name: string } }>()
  const id: string = parsed.id

  const chained = await app.inject().get('/users/1')
  app.inject('/users/1', (_err, cbRes) => {
    void cbRes?.statusCode
  })
  void [getCode, getBody, getPayload, getRaw, getHeader, id, chained.statusCode]
}

void run
