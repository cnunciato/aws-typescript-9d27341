import * as fs from "fs";
import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import * as apigateway from "@pulumi/aws-apigateway";

interface StaticSiteArgs {
    indexDocument?: string;
    errorDocument?: string;
    /** The base URL of the REST API, templated into the index page. */
    apiUrl?: pulumi.Input<string>;
}

class StaticSite extends pulumi.ComponentResource {
    public readonly bucketName: pulumi.Output<string>;
    public readonly cdnUrl: pulumi.Output<string>;

    constructor(name: string, args: StaticSiteArgs = {}, opts?: pulumi.ComponentResourceOptions) {
        super("my:components:StaticSite", name, args, opts);

        const indexDocument = args.indexDocument ?? "index.html";
        const errorDocument = args.errorDocument ?? "error.html";

        // S3 bucket for website content
        const bucket = new aws.s3.Bucket(`${name}-bucket`, {}, { parent: this });

        new aws.s3.BucketWebsiteConfiguration(`${name}-website-config`, {
            bucket: bucket.id,
            indexDocument: { suffix: indexDocument },
            errorDocument: { key: errorDocument },
        }, { parent: this });

        // Block all public access — CloudFront will access via OAC
        new aws.s3.BucketPublicAccessBlock(`${name}-public-access-block`, {
            bucket: bucket.id,
            blockPublicAcls: true,
            blockPublicPolicy: true,
            ignorePublicAcls: true,
            restrictPublicBuckets: true,
        }, { parent: this });

        // Origin Access Control for CloudFront
        const oac = new aws.cloudfront.OriginAccessControl(`${name}-oac`, {
            originAccessControlOriginType: "s3",
            signingBehavior: "always",
            signingProtocol: "sigv4",
        }, { parent: this });

        // CloudFront distribution
        const distribution = new aws.cloudfront.Distribution(`${name}-cdn`, {
            enabled: true,
            defaultRootObject: indexDocument,
            waitForDeployment: false,
            origins: [{
                originId: bucket.arn,
                domainName: bucket.bucketRegionalDomainName,
                originAccessControlId: oac.id,
            }],
            defaultCacheBehavior: {
                targetOriginId: bucket.arn,
                viewerProtocolPolicy: "redirect-to-https",
                allowedMethods: ["GET", "HEAD"],
                cachedMethods: ["GET", "HEAD"],
                forwardedValues: {
                    queryString: false,
                    cookies: { forward: "none" },
                },
            },
            restrictions: {
                geoRestriction: { restrictionType: "none" },
            },
            viewerCertificate: {
                cloudfrontDefaultCertificate: true,
            },
        }, { parent: this });

        // Bucket policy granting CloudFront access
        const callerIdentity = aws.getCallerIdentityOutput();

        new aws.s3.BucketPolicy(`${name}-bucket-policy`, {
            bucket: bucket.id,
            policy: pulumi.jsonStringify({
                Version: "2012-10-17",
                Statement: [{
                    Effect: "Allow",
                    Principal: {
                        Service: "cloudfront.amazonaws.com",
                    },
                    Action: "s3:GetObject",
                    Resource: pulumi.interpolate`${bucket.arn}/*`,
                    Condition: {
                        StringEquals: {
                            "AWS:SourceArn": pulumi.interpolate`arn:aws:cloudfront::${callerIdentity.accountId}:distribution/${distribution.id}`,
                        },
                    },
                }],
            }),
        }, { parent: this });

        // Upload the index page, templating in the API URL if provided.
        const rawHtml = fs.readFileSync("./index.html", "utf-8");
        const htmlContent = args.apiUrl
            ? pulumi.output(args.apiUrl).apply(url => rawHtml.replace("{{API_URL}}", url))
            : pulumi.output(rawHtml);

        new aws.s3.BucketObjectv2(`${name}-index`, {
            bucket: bucket.id,
            key: indexDocument,
            contentType: "text/html",
            source: htmlContent.apply(c => new pulumi.asset.StringAsset(c)),
        }, { parent: this });

        this.bucketName = bucket.id;
        this.cdnUrl = pulumi.interpolate`https://${distribution.domainName}`;
        this.registerOutputs({
            bucketName: this.bucketName,
            cdnUrl: this.cdnUrl,
        });
    }
}

// REST API with a greeting endpoint backed by a Lambda function.
const api = new apigateway.RestAPI("greeting-api", {
    routes: [
        {
            path: "/api/hello",
            method: "GET",
            eventHandler: new aws.lambda.CallbackFunction("greeting-handler", {
                callback: async () => {
                    return {
                        statusCode: 200,
                        headers: {
                            "Content-Type": "application/json",
                            "Access-Control-Allow-Origin": "*",
                        },
                        body: JSON.stringify({ greeting: "Hello from the API! Welcome aboard." }),
                    };
                },
            }),
        },
    ],
});

const site = new StaticSite("my-site", { apiUrl: api.url });

export const bucketName = site.bucketName;
export const cdnUrl = site.cdnUrl;
export const apiUrl = api.url;
