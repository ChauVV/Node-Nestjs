## Mục tiêu

- So sánh polling, long polling, Server-Sent Events (SSE) và WebSocket, rồi chọn đúng cho từng bài toán.
- Viết được SSE server bằng `node:http` và WebSocket server bằng thư viện `ws`, có heartbeat và xác thực.
- Scale kết nối realtime qua nhiều instance bằng Redis pub/sub.
- Xử lý các vấn đề vận hành: proxy buffering, idle timeout, reconnect, client chậm.

## Khái niệm

| | Short polling | Long polling | SSE | WebSocket |
|---|---|---|---|---|
| Chiều dữ liệu | Client hỏi | Client hỏi, server giữ đến khi có dữ liệu | Server → client | Hai chiều |
| Giao thức | HTTP | HTTP | HTTP (một response kéo dài) | HTTP Upgrade → frame WS |
| Tự reconnect | Không cần | Tự viết | **Có sẵn** (`EventSource`, `Last-Event-ID`) | Tự viết |
| Dữ liệu | Bất kỳ | Bất kỳ | Chỉ text (UTF-8) | Text và binary |
| Đi qua proxy/LB | Dễ | Dễ | Dễ (phải tắt buffering) | Cần hỗ trợ Upgrade |

**Long polling**: client gửi request, server giữ lại đến khi có sự kiện hoặc hết khoảng 30 giây, client nhận xong thì hỏi lại ngay. Cách này chạy được ở mọi nơi, nhưng mỗi message tốn một request, và dễ mất sự kiện xảy ra giữa hai lần hỏi.

**SSE** là một HTTP response với `Content-Type: text/event-stream` và không bao giờ kết thúc. Server ghi từng khối:

```text
id: 40
event: progress
data: {"jobId":"42","progress":40}

```

Mỗi message kết thúc bằng một dòng trống. `retry:` đặt thời gian reconnect, còn dòng bắt đầu bằng `:` là comment, thường dùng làm heartbeat. Khi mất kết nối, trình duyệt tự nối lại và gửi header `Last-Event-ID`, nhờ vậy server biết cần gửi tiếp từ đâu. API của OpenAI và Anthropic cũng stream token bằng SSE (xem bài Tích hợp AI).

**WebSocket** bắt đầu bằng một request HTTP có header `Upgrade: websocket`. Server trả `101 Switching Protocols`, sau đó cả hai bên gửi frame tự do (text, binary, và frame điều khiển ping/pong). Bạn phải tự xây reconnect, ID message và "room" (hoặc dùng Socket.IO, Nest gateway).

### Khi nào chọn gì

- **Tiến độ job (OCR 0→100%), thông báo, stream token LLM, dashboard** → **SSE**. Đơn giản, vẫn là HTTP nên dùng lại được middleware, cookie auth, log, và có sẵn reconnect.
- **Cùng soạn thảo hợp đồng, chat, hiện ai đang xem tài liệu (presence)** → **WebSocket**, vì client gửi lên liên tục.
- **Cập nhật hiếm, hạ tầng hạn chế** → polling, cách nhàm chán nhưng chắc chắn.

Giới hạn của SSE cần biết:
- `EventSource` **không đặt được header tuỳ ý** như `Authorization`. Dùng cookie, hoặc tự đọc stream bằng `fetch()` + `ReadableStream`.
- Trên HTTP/1.1, trình duyệt chỉ mở **6 kết nối mỗi domain**, dùng chung cho mọi tab. Dùng HTTP/2 để tránh giới hạn này.

### Heartbeat và kết nối "half-open"

Load balancer và NAT cắt kết nối im lặng sau một thời gian (AWS ALB mặc định 60s, nginx `proxy_read_timeout` 60s). Ngược lại, khi client biến mất mà không gửi FIN (mất wifi, điện thoại ngủ), server không hề biết và giữ socket mãi. Mỗi socket như vậy là một memory leak. Cách xử lý là **heartbeat**: WebSocket thì `ping` mỗi 30s, không nhận được `pong` thì `terminate()`. SSE thì ghi `: ping` mỗi 15–30s.

### Scale qua nhiều instance

```text
Client A ──ws──► Instance 1 ──PUBLISH──►┐
                                         Redis pub/sub
Client B ──ws──► Instance 2 ◄─SUBSCRIBE──┘   (mỗi instance nhận rồi phát cho client CỦA NÓ)
```

Client A và B nối vào hai instance khác nhau. Sự kiện phát sinh ở instance 1 phải đến được B. Mỗi instance subscribe một channel Redis. Khi có sự kiện, instance nào cũng chỉ `PUBLISH`, rồi tất cả các instance (kể cả chính nó) nhận về và gửi cho client của mình.

- Pub/sub là **at-most-once**: instance mất kết nối Redis vài giây thì mất message. Client phải **resync** khi reconnect (tải lại trạng thái, hoặc dùng `Last-Event-ID`). Nếu cần bền hơn thì dùng Redis Streams.
- Với tiến độ job, `QueueEvents` của BullMQ đã đọc từ Redis Stream, nên mọi instance đều nhận được sự kiện.
- **Sticky session** không cần cho WebSocket/SSE thuần (chỉ có một kết nối dài). Nó chỉ cần cho Socket.IO khi fallback sang long polling. Socket.IO và Nest gateway có `@socket.io/redis-adapter` làm sẵn phần fan-out.

## Ví dụ

SSE báo tiến độ OCR, chỉ dùng `node:http`. Chạy rồi thử `curl -N http://localhost:3000/jobs/42/events`:

```js
// sse.mjs
import http from 'node:http';

http
  .createServer((req, res) => {
    const match = req.url.match(/^\/jobs\/([\w-]+)\/events$/);
    if (!match) return res.writeHead(404).end();
    const jobId = match[1];

    // Khi reconnect, trình duyệt tự gửi id cuối cùng đã nhận
    let progress = Number(req.headers['last-event-id'] ?? 0);
    if (progress >= 100) return res.writeHead(204).end(); // 204 = bảo EventSource đừng reconnect nữa

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // tắt buffering nếu đi qua nginx
    });
    res.write('retry: 3000\n\n'); // mất kết nối thì 3s sau client tự nối lại

    const send = (event, data) =>
      res.write(`id: ${progress}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    // Giả lập job OCR; thực tế lấy từ BullMQ QueueEvents hoặc Redis pub/sub
    const tick = setInterval(() => {
      progress += 20;
      send('progress', { jobId, progress });
      if (progress >= 100) {
        send('done', { jobId, pages: 12 });
        res.end();
      }
    }, 500);

    // Dòng comment (bắt đầu bằng ':') giữ kết nối sống qua proxy/LB
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);

    // Dùng res 'close' (không phải req): chạy khi client ngắt HOẶC khi ta end()
    res.on('close', () => {
      clearInterval(tick);
      clearInterval(heartbeat);
    });
  })
  .listen(3000, () => console.log('http://localhost:3000/jobs/42/events'));
```

Phía trình duyệt (React):

```js
const es = new EventSource(`/jobs/${jobId}/events`, { withCredentials: true });
es.addEventListener('progress', (e) => setProgress(JSON.parse(e.data).progress));
es.addEventListener('done', () => es.close()); // không close thì EventSource sẽ tự reconnect
```

Thử `curl -N -H 'Last-Event-ID: 60' ...` để thấy server gửi tiếp từ 80. Với `Last-Event-ID: 100`, server trả `204`.

WebSocket với `ws` (`npm i ws`). Ví dụ này xác thực **trước khi** upgrade, có "room" theo hợp đồng, heartbeat và giới hạn kích thước message:

```js
// ws-server.mjs
import http from 'node:http';
import { WebSocketServer } from 'ws';

const server = http.createServer((req, res) => res.end('ok'));
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, socket, head) => {
  // Thực tế: verify cookie session hoặc ticket ngắn hạn, và kiểm tra req.headers.origin
  const token = new URL(req.url, 'http://x').searchParams.get('token');
  if (token !== 'dev-token') {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', console.error);
  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return ws.close(1003, 'invalid json');
    }
    if (msg.type === 'join') ws.room = `contract:${msg.contractId}`; // thực tế: kiểm tra quyền!
    if (msg.type === 'comment') broadcastLocal(ws.room, { type: 'comment', text: msg.text });
  });
});

function broadcastLocal(room, payload) {
  const data = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.room === room && client.readyState === client.OPEN) client.send(data);
  }
}

// Heartbeat: client nào không trả pong từ vòng trước thì bị terminate
const interval = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);
wss.on('close', () => clearInterval(interval));

server.listen(3000, () => console.log('ws://localhost:3000/?token=dev-token'));
```

Node 22 có sẵn `WebSocket` client global, nên test được mà không cần cài thêm gì:

```js
// ws-client.mjs
const ws = new WebSocket('ws://localhost:3000/?token=dev-token');
ws.onopen = () => {
  ws.send(JSON.stringify({ type: 'join', contractId: 7 }));
  ws.send(JSON.stringify({ type: 'comment', text: 'Điều 5.2 cần sửa' }));
};
ws.onmessage = (e) => console.log('nhận:', e.data);
```

Fan-out qua nhiều instance bằng Redis pub/sub (`npm i ioredis`). Thêm đoạn này vào `ws-server.mjs`, rồi gọi `broadcast()` thay cho `broadcastLocal()` trong handler `message`:

```js
import Redis from 'ioredis';

const pub = new Redis();
const sub = pub.duplicate(); // connection đang SUBSCRIBE không chạy được lệnh khác

await sub.subscribe('contract-events');
sub.on('message', (_channel, raw) => {
  const { room, payload } = JSON.parse(raw);
  broadcastLocal(room, payload); // mỗi instance chỉ gửi cho client của chính nó
});

const broadcast = (room, payload) => pub.publish('contract-events', JSON.stringify({ room, payload }));
```

## Lỗi thường gặp

- **Mỗi kết nối SSE tạo một `QueueEvents` hoặc một Redis subscriber riêng.** 10k client thành 10k connection Redis. Mỗi process chỉ nên có **một** subscriber, rồi fan-out trong RAM qua `Map<jobId, Set<res>>`.
- **Quên dọn dẹp khi client ngắt.** Interval, listener và entry trong `Map` còn sót lại gây memory leak (xem bài Hiệu năng). Luôn dọn trong `res.on('close')` hoặc `ws.on('close')`.
- **Proxy buffer response SSE.** Client nhận mọi thứ một lần ở cuối. Với nginx, đặt `proxy_buffering off` hoặc header `X-Accel-Buffering: no`. Đồng thời tắt nén cho `text/event-stream`.
- **Không kiểm tra `Origin` khi xác thực WebSocket bằng cookie.** Trang độc hại có thể mở WebSocket tới server của bạn bằng cookie của nạn nhân (Cross-Site WebSocket Hijacking).
- **Đưa JWT dài hạn vào query string.** Token sẽ nằm trong access log của proxy. Hãy dùng ticket ngắn hạn, chỉ dùng một lần, lấy qua một API có auth.
- **Không xử lý client chậm.** `ws.send()` vẫn nhận dữ liệu dù mạng client chậm, nên `bufferedAmount` cứ tăng. Hãy kiểm tra và ngắt client khi vượt ngưỡng. Với SSE, `res.write()` trả về `false` là dấu hiệu tương tự (xem bài Streams).
- **Deploy làm hàng chục nghìn client reconnect cùng lúc.** Client nên reconnect với exponential backoff có jitter.

## Câu hỏi phỏng vấn

**1. Bạn chọn SSE hay WebSocket để báo tiến độ xử lý hợp đồng? Vì sao?**

> Gợi ý: SSE, vì dữ liệu chỉ đi một chiều từ server. SSE chạy trên HTTP thường nên dùng lại được auth bằng cookie, middleware, log, HTTP/2, và có sẵn reconnect cùng `Last-Event-ID`. WebSocket đáng dùng khi client gửi lên liên tục với độ trễ thấp (cùng soạn thảo, chat, presence) hoặc cần truyền binary. Có thể dùng cả hai: SSE cho thông báo, WebSocket cho màn hình soạn thảo.

**2. Làm sao scale WebSocket lên 10 instance sau load balancer?**

> Gợi ý: Mỗi instance giữ kết nối của client mình. Sự kiện được phát qua một broker chung (Redis pub/sub, Redis Streams, NATS), và mỗi instance fan-out cho client local. Socket.IO thì dùng redis adapter. Cần chú ý: pub/sub có thể mất message nên client phải resync khi reconnect; giới hạn file descriptor (`ulimit`); bộ nhớ cho mỗi kết nối; idle timeout của LB; deploy rolling kèm reconnect có jitter. Sticky session chỉ cần khi có fallback long polling.

**3. Vì sao cần heartbeat dù TCP đã có keepalive?**

> Gợi ý: TCP keepalive mặc định của OS thường là 2 giờ và không đi qua proxy L7. LB và NAT cắt kết nối im lặng sau khoảng 60s. Ping/pong ở tầng ứng dụng vừa giữ kết nối "có hoạt động", vừa phát hiện kết nối half-open (client đã biến mất) để `terminate()` và giải phóng bộ nhớ. Client cũng dùng heartbeat để phát hiện server chết và reconnect.

**4. Xác thực cho WebSocket và SSE thế nào?**

> Gợi ý: Xác thực lúc handshake, trước `handleUpgrade`, bằng cookie session (kèm kiểm tra `Origin`) hoặc ticket ngắn hạn dùng một lần trong query string. Kiểm tra quyền theo từng room hoặc tài liệu khi `join`, không chỉ lúc kết nối. Kết nối sống lâu hơn token, nên phải đóng kết nối khi token hết hạn hoặc khi quyền bị thu hồi (lắng nghe sự kiện revoke). `EventSource` không gửi được header `Authorization`, vì vậy dùng cookie, hoặc dùng `fetch` để đọc stream.

**5. Long polling khác short polling thế nào, khi nào vẫn nên dùng?**

> Gợi ý: Short polling hỏi định kỳ, nên tốn request và có độ trễ bằng chu kỳ hỏi. Long polling giữ request đến khi có dữ liệu, nên độ trễ thấp hơn và đi qua được mọi proxy hay firewall chặn Upgrade. Vẫn nên dùng khi môi trường doanh nghiệp chặn WebSocket hoặc SSE, khi tần suất cập nhật thấp, hoặc làm fallback (Socket.IO làm đúng như vậy).

## Bài tập

1. Mở `sse.mjs` bằng `EventSource` trong trình duyệt. Tắt server giữa chừng rồi bật lại, quan sát trong DevTools rằng request mới có header `Last-Event-ID`.
2. Nối SSE với BullMQ: một `QueueEvents` duy nhất cho mỗi process, và `Map<jobId, Set<res>>` để gửi sự kiện `progress` cho đúng client (dùng `ocr-queue.mjs` của bài Queue).
3. Chạy hai bản `ws-server.mjs` trên cổng 3000 và 3001 có Redis pub/sub. Client nối vào 3000 phải nhận được comment gửi từ client nối vào 3001.
4. Giả lập client chậm: gửi 10 MB message liên tục, theo dõi `ws.bufferedAmount`, và `terminate()` khi vượt 1 MB.

## Đọc thêm

- [MDN: Using server-sent events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events)
- [HTML Standard: Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
- [ws: README (heartbeat, noServer, auth)](https://github.com/websockets/ws)
- [Node.js: WebSocket global](https://nodejs.org/api/globals.html#class-websocket)
- [NestJS: Gateways](https://docs.nestjs.com/websockets/gateways)
- [Redis: Pub/Sub](https://redis.io/docs/latest/develop/pubsub/)
