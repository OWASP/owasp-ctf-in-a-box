output "event_url" {
  description = "Where the leaderboard and sign-in answer. Use this as the OAuth app's base, with its callback at /api/auth/callback/github."
  value       = local.event_url
}

output "alb_dns_name" {
  description = "The load balancer's hostname. Point your DNS at this if you did not set route53_zone_id."
  value       = aws_lb.main.dns_name
}

output "alb_zone_id" {
  description = "Hosted-zone id of the ALB, for an alias record in a zone this module does not manage."
  value       = aws_lb.main.zone_id
}

output "ecr_app_repository_url" {
  description = "Push the app image here — deploy.sh does. Terraform cannot build images."
  value       = aws_ecr_repository.main["app"].repository_url
}

// "" when the event does not run Secure Development: registry.tf creates the
// repository only then, and deploy.sh reads the empty string as "publish app
// only". A failed read is a different thing, and deploy.sh refuses it.
output "ecr_sync_repository_url" {
  description = "deploy.sh builds ./sync and pushes it here. Empty when enable_secure_development is false."
  value       = local.run_sync ? aws_ecr_repository.main["sync"].repository_url : ""
}

output "ecr_scorer_repository_url" {
  description = "deploy.sh mirrors the event org's scorer package here. Empty when enable_secure_development is false."
  value       = local.run_scorer ? aws_ecr_repository.main["scorer"].repository_url : ""
}

output "cluster_name" {
  description = "ECS cluster, for `aws ecs execute-command` and the console."
  value       = aws_ecs_cluster.main.name
}

output "redis_primary_endpoint" {
  description = "ElastiCache primary endpoint. srh alone can reach it; nothing else has a route."
  value       = aws_elasticache_replication_group.main.primary_endpoint_address
}

output "services_running" {
  description = "Which services this event actually runs, following the enabled modules."
  value = compact([
    "app",
    "srh",
    local.run_scorer ? "scorer" : "",
    local.run_sync ? "sync" : "",
  ])
}

output "secrets_kms_key_arn" {
  description = "The KMS key every SecureString under ssm_prefix must use. The execution role's kms:Decrypt names this key and nothing else, so a parameter encrypted under a different key cannot be read by the tasks."
  value       = aws_kms_key.secrets.arn
}

output "ssm_prefix" {
  description = "Where this stack's SecureStrings live. deploy.sh writes the admin claim-code hash at <ssm_prefix>/ADMIN_CLAIM_CODE_HASH."
  value       = var.ssm_prefix
}

output "next_steps" {
  description = "What to do after apply."
  value       = <<-EOT
    1. Put the event secrets in SSM as SecureStrings under ${var.ssm_prefix},
       ENCRYPTED WITH THIS EVENT'S KEY. --key-id is not optional: the tasks'
       decrypt grant names only this key, so a parameter stored under any
       other one fails at task start with an AccessDeniedException on KMS.
       One command per secret, the same list as the module README; only
       GITHUB_CLIENT_SECRET needs a value you paste in.

         P=${var.ssm_prefix}
         K=${aws_kms_alias.secrets.name}
         R=${var.region}
         aws ssm put-parameter --region $R --type SecureString --key-id $K --name $P/BETTER_AUTH_SECRET   --value "$(openssl rand -base64 32)"
         aws ssm put-parameter --region $R --type SecureString --key-id $K --name $P/SRH_TOKEN            --value "$(openssl rand -hex 24)"
         aws ssm put-parameter --region $R --type SecureString --key-id $K --name $P/GITHUB_CLIENT_SECRET --value "<the OAuth app's client secret>"
         # Secure Development only:
         aws ssm put-parameter --region $R --type SecureString --key-id $K --name $P/GITHUB_APP_PRIVATE_KEY --value "$(base64 < app.private-key.pem | tr -d '\n')"
         aws ssm put-parameter --region $R --type SecureString --key-id $K --name $P/SCORER_TOKEN           --value "$(openssl rand -hex 24)"
         # behind_cloudflare = true only, the SAME value as the zone's
         # x-ctf-origin-secret Transform Rule (docs/hosting.md):
         aws ssm put-parameter --region $R --type SecureString --key-id $K --name $P/CLOUDFLARE_ORIGIN_SECRET --value "<the value in the Cloudflare rule>"

       (REDIS_AUTH_TOKEN and SRH_CONNECTION_STRING are written there by
       Terraform, already under that key. ADMIN_CLAIM_CODE_HASH is written
       there by deploy.sh in step 3.)
    2. Build, mirror and push the images (app; sync and scorer on a Secure
       Development event), if you have not already for this revision:
         ./deploy.sh --scorer-source <SCORE_IMAGE>
    3. Create the admin claim code. This apply made its parameter, so run,
       after it (Secure Development: add --scorer-source <SCORE_IMAGE>):
         ./deploy.sh --skip-build --new-admin-code
       It prints the code ONCE: open ${local.event_url}/admin/claim, sign in
       and enter it. Lost it, or locked out? Run the same command again.
    4. If you did not set route53_zone_id, point ${var.domain} at ${aws_lb.main.dns_name}
    5. Set the OAuth app callback to ${local.event_url}/api/auth/callback/github
    6. Tear the event down when it ends:  terraform destroy
  EOT
}

output "uptime_alarm" {
  description = "The uptime alarm on /health/deep, or null when alert_email is empty. The address must follow the confirmation link AWS e-mails it before any alert is delivered."
  value = local.uptime_alarm ? {
    alarm_name      = aws_cloudwatch_metric_alarm.uptime[0].alarm_name
    health_check_id = aws_route53_health_check.deep[0].id
    region          = local.route53_metrics_region
    topic_arn       = aws_sns_topic.alerts[0].arn
  } : null
}
