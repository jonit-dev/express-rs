// Compiles against express-rs and against express (tsconfig.express.json maps the specifier).
import cookieParser from 'cookie-parser'
import express, { type NextFunction, type Request, type Response, Router } from 'express-rs'
import session from 'express-session'
import helmet from 'helmet'
import passport from 'passport'

const app = express()
app.use(helmet())
app.use(cookieParser('secret'))
app.use(session({ secret: 's', resave: false, saveUninitialized: false }))
app.use(passport.initialize())
app.use(express.json())

const router = Router()
router.get('/users/:id', (req: Request<{ id: string }>, res: Response) => {
  const sid: string = req.session.id
  const signed: string | undefined = req.signedCookies.token
  const plain: string | undefined = req.cookies.theme
  const logged: boolean = req.isAuthenticated()
  res.status(200).json({ id: req.params.id, sid, signed, plain, logged })
})
router.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).send(err.message)
})
app.use('/api', router)

const server = app.listen(0, () => server.close())
