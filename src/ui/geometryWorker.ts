import { openArchive } from "../shared/parser";
import { compareGeometry } from "../shared/comparison";

self.onmessage = async ({ data }) => {
  try {
    const source = await openArchive(data.file);
    let message: string;
    try {
      message = await compareGeometry(
        source,
        data.name,
        data.layers,
        new AbortController().signal,
      );
    } finally {
      await source.close();
    }
    self.postMessage({ message });
  } catch (error) {
    self.postMessage({ message: String(error) });
  }
};
