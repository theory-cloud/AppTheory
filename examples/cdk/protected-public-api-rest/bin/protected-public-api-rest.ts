#!/usr/bin/env node

import * as cdk from "aws-cdk-lib";

import { AppTheoryProtectedPublicApiRestExample } from "../lib/protected-public-api-rest-stack";

const app = new cdk.App();

new AppTheoryProtectedPublicApiRestExample(app, "AppTheoryProtectedPublicApiRestExample");
