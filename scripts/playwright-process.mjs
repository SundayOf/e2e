import { pathToFileURL } from 'node:url';

let stopping = false;
function interrupt() {
  // В Windows kill('SIGINT') завершает процесс, поэтому вызываем обработчик внутри CLI.
  if (process.listenerCount('SIGINT')) process.emit('SIGINT');
  else setTimeout(interrupt, 20).unref();
}
process.on('message', message => {
  if (message?.method !== 'stop' || stopping) return;
  stopping = true;
  interrupt();
});
// IPC не должен удерживать процесс после завершения CLI.
process.channel?.unref();
process.argv.splice(1, 1);
await import(pathToFileURL(process.argv[1]).href);
