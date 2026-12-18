/** Verify the portable contract and command settings on a macOS host. */
import { createBareMacosDriver } from '../../src/bare-driver.js';
import { runBareConformance } from '../support/bare-conformance.js';
import { runBareIntegration } from './integration.js';

runBareConformance('darwin', createBareMacosDriver);
runBareIntegration('darwin', createBareMacosDriver);
