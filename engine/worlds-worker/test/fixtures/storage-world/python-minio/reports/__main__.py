"""A reports CLI: lists the stored reports and writes a summary next to them.

Its object store is reached through S3_ENDPOINT, which a storage world binds
to an owned S3-compatible engine seeded with synthetic objects.
"""
import os

import boto3
from botocore.config import Config


def main():
    s3 = boto3.client("s3", endpoint_url=os.environ["S3_ENDPOINT"], config=Config(s3={"addressing_style": "path"}))
    keys = [item["Key"] for item in s3.list_objects_v2(Bucket="reports").get("Contents", [])]
    s3.put_object(Bucket="reports", Key="summary.txt", Body=f"reports={len(keys)}\n".encode())
    for item in s3.list_objects_v2(Bucket="reports")["Contents"]:
        print(f"reports/{item['Key']}")


main()
