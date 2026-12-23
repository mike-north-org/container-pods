## Node runtime

`createNodeRuntime` observes a caller-supplied collector connection. The
connector receives the request bytes and an `AbortSignal` and
returns an async iterable of bytes with a `close()` method. It is responsible
for transmitting the request and releasing its transport when closed. The
caller supplies the capacity and an abortable reconnect delay; the
runtime does not open sockets or choose a schedule.
Capacity independently bounds queued reports and pending reads. Further reads
reject with `RuntimeCapacityError`.
What the runtime retains after a call returns or across an await is bounded by
configured capacities. Transient work within a synchronous call is excluded.
A transport chunk supplied by the caller may
remain referenced until decoded, as normal streaming backpressure, and is then
released. A waiting admitted reader receives a report
before it is queued or an overflow drop is counted. Iterator return and throw
end that iterator and settle its pending reads immediately.

Async iteration receives reports with the collector subject, timeline, sequence,
replay status, completeness and readings. Raw values are decimal strings;
missing values are null. Report time is the checkpoint wall anchor advanced by
the elapsed boot milliseconds carried by ticks.
Queued report identities (timeline, subject, sequence) are unique across
reconnections, including returns to an earlier collector. The current timeline's
frontier also suppresses replay. Delivery across time is not exactly once;
consumers must deduplicate delivered reports using their provenance. Overflow
evicts the oldest queued report and increments `health().drops`.
`health().events` holds recent timeline changes, gap ranges, and terminal
reasons even when no sample is produced. The history is bounded by capacity;
`health().eventDrops` counts events evicted from it.
`health()` reports observed
connection state, `lastError` as a bounded name/message string summary, and the number of reports dropped when the
queue was full. Node reachability is unknown; the runtime does not perform a
reachability probe. Lifecycle and settings operations remain with the caller's driver.
`stop()` aborts the
connection and delay and ends pending reads. The
connector and delay must cooperate with the supplied signal for stop to finish.
Each connection and delay receives a separate signal and a registration function
for one asynchronous cancellation action. The runtime awaits that action and
records failures in health. Signal listeners must be removed when their work
settles and must not throw or return rejected promises; register asynchronous
cleanup instead.

The embedding process supplies the transport it already owns:

```ts
import { createNodeRuntime } from 'container-pods';

declare const connectCollector: Parameters<typeof createNodeRuntime>[0]['connect'];
declare const waitBeforeReconnect: Parameters<typeof createNodeRuntime>[0]['delay'];
declare const reportCapacity: Parameters<typeof createNodeRuntime>[0]['capacity'];

// connectCollector sends the supplied request and returns an async byte stream
// with close(); waitBeforeReconnect resolves when its signal is aborted.
const runtime = createNodeRuntime({
  connect: connectCollector,
  delay: waitBeforeReconnect,
  capacity: reportCapacity,
});

for await (const report of runtime) {
  console.log(report.subject, report.timeline, report.seq, report.values);
  break;
}
await runtime.stop();
```

The example's `connectCollector`, `waitBeforeReconnect`, and
`reportCapacity` are supplied by the embedding process. The connector and delay
must settle after abort; the runtime cannot force an arbitrary caller promise
to finish. Iterator reads reject with `RuntimeStoppedError` after stop. Reports can
be lost when the queue fills, so consult `health().drops` when consuming them.
