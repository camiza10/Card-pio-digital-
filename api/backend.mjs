import { createFunctionHandler } from '../server/src/vercelRuntime.mjs';

// O runtime Node da plataforma pode não injetar NODE_ENV em projetos sem framework.
process.env.NODE_ENV ??= 'production';

// A plataforma fornece o socket HTTP. Não iniciar outro listener ou encerrar o processo.
export default createFunctionHandler();
