import { exportSelection } from "./export";
import { ImportPage } from "./import";
import { message, type Reply, type Request } from "./bridge";

let exporting: AsyncGenerator<Reply> | undefined;
let importing: ImportPage | undefined;

function reset() {
  exporting = undefined;
  const job = importing;
  importing = undefined;
  job?.close();
}

async function handle(request: Request): Promise<Reply> {
  switch (request.type) {
    case "reset":
      reset();
      return { type: "ready" };
    case "begin":
      reset();
      importing = new ImportPage();
      return { type: "ready" };
    case "export":
    case "pull": {
      if (request.type === "export") {
        reset();
        exporting = exportSelection();
      }
      if (!exporting) break;
      const next = await exporting.next();
      if (next.done) break;
      if (next.value.type === "done") reset();
      return next.value;
    }
    case "upload":
      if (!importing) break;
      await importing.upload(request.image);
      return { type: "ready" };
    case "create":
      if (importing) return importing.create(request.layers);
      break;
    case "finish": {
      if (!importing) break;
      const result = importing.finish();
      reset();
      return result;
    }
  }
  throw new Error("No active transfer. Start again.");
}

penpot.flags.naturalChildOrdering = true;
penpot.ui.onMessage<Request>(async (request) => {
  try {
    penpot.ui.sendMessage(await handle(request), true);
  } catch (error) {
    reset();
    penpot.ui.sendMessage({ type: "error", message: message(error) });
  }
});
penpot.ui.open("Penpot Bridge", "index.html", { width: 400, height: 535 });
