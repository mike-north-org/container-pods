/** Verify the portable contract and command settings on a Linux host. */
import { createBareLinuxDriver } from '../../src/bare-driver.js';
import { runBareConformance } from '../support/bare-conformance.js';
import { runBareIntegration } from './integration.js';

runBareConformance('linux', createBareLinuxDriver);
runBareIntegration('linux', createBareLinuxDriver);
