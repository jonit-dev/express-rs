// Audit napi-unsafe-2 fixture: a hello app; the test starts it under a low `ulimit -n`. Prints `ready <port>`.
import { express } from '../_target.mjs'

const app = express()
app.get('/', (req, res) => res.send('ok'))
const server = app.listen(0, '127.0.0.1', () => console.log(`ready ${server.address().port}`))
