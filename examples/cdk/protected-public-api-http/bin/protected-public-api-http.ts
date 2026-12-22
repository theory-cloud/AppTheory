#!/usr/bin/env node

import * as cdk from "aws-cdk-lib";

import { AppTheoryProtectedPublicApiHttpExample } from "../lib/protected-public-api-http-stack";

const app = new cdk.App();

new AppTheoryProtectedPublicApiHttpExample(app, "AppTheoryProtectedPublicApiHttpExample");
