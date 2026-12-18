#!/usr/bin/env bash
# Provision a KVM-capable host on AWS for the Resolve Firecracker substrate.
# NOTE: standard EC2 instances do NOT expose /dev/kvm (no nested virt). You need a
# BARE-METAL instance (*.metal) — that's AWS's own recommendation for Firecracker.
set -euo pipefail

REGION="${REGION:-us-east-1}"
TYPE="${TYPE:-c5.metal}"                      # bare metal -> real /dev/kvm
KEY="${KEY:?set KEY (EC2 key pair name)}"
SG="${SG:?set SG (security group id)}"
SUBNET="${SUBNET:?set SUBNET (subnet id)}"
AMI="${AMI:-}"                               # Ubuntu 22.04; auto-resolve if empty

if [[ -z "$AMI" ]]; then
  AMI=$(aws ec2 describe-images --region "$REGION" --owners 099720109477 \
    --filters "Name=name,Values=ubuntu/images/hvm-ssd/ubuntu-jammy-22.04-amd64-server-*" \
    --query 'sort_by(Images,&CreationDate)[-1].ImageId' --output text)
fi
echo ">> using AMI $AMI on $TYPE ($REGION)"

IID=$(aws ec2 run-instances --region "$REGION" \
  --image-id "$AMI" --instance-type "$TYPE" \
  --key-name "$KEY" --security-group-ids "$SG" --subnet-id "$SUBNET" \
  --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=200,VolumeType=gp3}' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=resolve-lab}]' \
  --query 'Instances[0].InstanceId' --output text)
echo ">> launched $IID (bare metal boot takes several minutes)"

aws ec2 wait instance-running --region "$REGION" --instance-ids "$IID"
IP=$(aws ec2 describe-instances --region "$REGION" --instance-ids "$IID" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' --output text)
echo ">> instance $IID at $IP"
echo ">> verify after SSH:  ls -l /dev/kvm   (bare metal exposes it)"
echo ">> Next: scp setup_firecracker.sh ubuntu@$IP: && ssh ubuntu@$IP 'sudo bash setup_firecracker.sh'"
