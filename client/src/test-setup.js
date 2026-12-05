import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// Testing Library only unmounts between tests on its own when vitest globals are on.
afterEach(cleanup);
