# UniCred Backend

The API behind UniCred, a platform where universities manage results, timetables, achievements, internships and announcements. Many schools share one deployment, and each school sees only its own data. AI apps can connect through a built-in MCP server.

**Frontend:** [unicred-main](https://github.com/ashcodes404/unicred-main)

**Stack:** Node.js, Express 5, Prisma, MySQL, Redis (BullMQ and caching), Razorpay, Cloudinary, Resend

## Architecture

```mermaid
flowchart LR
  Web[React frontend] -->|login JWT| API[Express REST API]
  AI[AI app, e.g. Claude Code] -->|personal MCP token| MCP["MCP endpoint /api/mcp"]
  API --> Services
  MCP -->|read-only tools| Services
  Services --> DB[(MySQL)]
  Services --> Cache[(Redis cache)]
  Services --> Queue[BullMQ workers] --> Jobs[Emails, invoices, results]
```

Each feature lives in `src/modules/<feature>` as routes → controller → service → repository. The MCP tools in `src/mcp` call the same services as the REST API.

## Roles

| Role | Can do |
|---|---|
| Admin | Manage one school: users, departments, grading, subscription |
| HOD | Manage one department: sessions, assignments, timetables, results |
| Faculty | Enter marks, review achievements |
| Student | View own results and timetable, submit achievements and internships |

## Setup

Requires Node.js 20+ and MySQL. Redis is optional for local development.

```bash
npm install
```

```bash
cp .env.example .env
```

Fill in `.env`, then create the tables in a new, empty local database:

```bash
npx prisma db push
```

```bash
node prisma/seed-grading.js
```

```bash
node prisma/seed-subscription-plans.js
```

To update an existing deployed database, apply the pending migrations instead:

```bash
npx prisma migrate deploy
```

Start the server:

```bash
npm run dev
```

## MCP server

[MCP](https://modelcontextprotocol.io) lets an AI app use UniCred on a user's behalf, for example to answer "What is my CGPA?".

| Tool | Roles |
|---|---|
| `list_departments` | All |
| `list_announcements` | All |
| `list_timetable_documents` | HOD, faculty, student |
| `get_my_cgpa` | Student |
| `list_assigned_achievements` | HOD, faculty |

### Connect an AI app

**Live server:** `https://unicred-backend.onrender.com/api/mcp` (Streamable HTTP, token sent as a Bearer token)

1. Log in to UniCred, open **Connect AI** and create a token. It is shown only once, so treat it like a password.
2. Copy the **Claude Code command** from the page and run it in a terminal, not in the Claude chat. It looks like this:

   ```bash
   claude mcp add --transport http unicred-student https://unicred-backend.onrender.com/api/mcp --header "Authorization: Bearer YOUR_MCP_TOKEN"
   ```

   This adds the server for the current folder only. Add `--scope user` to use it in every folder.

3. Check that it says **Connected**:

   ```bash
   claude mcp list
   ```

4. Run `claude` and ask a question, such as "What is my CGPA?".

| Problem | Fix |
|---|---|
| `401 Invalid, expired or revoked MCP token` | Check that `YOUR_MCP_TOKEN` was replaced with the real token. If it was, create a new one. |
| Times out on the first try | The hosted server may be waking up. Try again after a minute. |
| A tool is missing | Each role sees only its own tools (see the table above). |

<details>
<summary>Create a token through the API (local development)</summary>

Log in with `POST /api/auth/login`, copy the `accessToken`, then run:

```bash
curl -X POST http://localhost:5000/api/mcp-tokens \
  -H "Authorization: Bearer YOUR_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "My laptop", "expiresInDays": 30}'
```

Use `http://localhost:5000/api/mcp` as the server address. `GET /api/mcp-tokens` lists your tokens and `DELETE /api/mcp-tokens/:id` revokes one.

</details>

### Security design

- **Separate tokens.** MCP tokens work only on `/api/mcp`, are stored as SHA-256 hashes, expire within 90 days and can be revoked.
- **Identity never comes from the AI.** User, student and school ids are taken from the token's owner, so a prompt cannot ask for someone else's data.
- **Role-based tools.** A tool the user's role may not use is not registered for them at all.
- **Live checks.** Role, account status and school subscription are read from the database on every request.
- **Read-only, minimal output.** No tool changes data, and each returns only selected fields. This limits what a prompt injection in, say, an announcement could do.
- **Limits and logs.** 60 requests per minute per user, and every tool call is written to the audit log.

## Tests

The tests start the real app and use a real MCP client. They need an empty MySQL database whose name contains `test`; they never use `DATABASE_URL`.

```bash
TEST_DATABASE_URL=mysql://root:password@localhost:3306/unicred_test npm test
```
