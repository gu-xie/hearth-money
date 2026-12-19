// Synthetic decision provider for the Settings check. The Rust client connects
// over loopback in its own network namespace, including in Docker.
import { createServer } from "node:http";

const server = createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.method === "GET" && req.url === "/v1/models") {
    res.end(JSON.stringify({ data: [{ id: "hearth-mock-v1" }] }));
  } else if (req.method === "POST" && req.url === "/v1/decide") {
    res.end(JSON.stringify({ label: "Coffee & Cafes", confidence: 0.97 }));
  } else {
    res.writeHead(404).end();
  }
});

server.listen(0, "127.0.0.1", () => console.log(server.address().port));
