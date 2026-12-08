import { main } from "../../dist/index.js";

// The bundled library entry can live in a shared chunk. Start its exported
// application explicitly so startup does not depend on the chunk's filename.
await main();
