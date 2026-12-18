// A stand-in for src/main.ts: listens on $OFFICE_PORT, answers 200, stops on SIGINT.
import http from "node:http";
const port = Number(process.env.OFFICE_PORT);
const server = http.createServer((_req, res) => res.end("ok"));
server.listen(port, "127.0.0.1");
process.on("SIGINT", () => server.close(() => process.exit(0)));
