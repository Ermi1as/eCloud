/* Cloud Vault configuration — same Supabase project and EmailJS account as the original app,
 * so existing accounts, passwords and files keep working. */
window.VAULT_CFG = {
  supabase: {
    url: 'https://uhskcvofnxrqzouhbepj.supabase.co',
    anonKey: 'sb_publishable_TBVvLJlFeJKoScE7L74Qfg_RSGu_nOn',
    usersTable: 'galmee_user_data'
  },
  emailjs: {
    serviceId: 'service_44bl0ou',
    templateId: 'template_okbudhx',
    publicKey: 'N6MGaCfwC5sZuPc7x',
    privateKey: 'FPOwSdssLbQBvJOozl7as'
  },
  vault: {
    bucket: 'galmee_files',
    table: 'galmee_files',
    quotaBytes: 5 * 1024 * 1024 * 1024,   // 5 GB
    maxFileBytes: 50 * 1024 * 1024
  },
  appName: 'Cloud Vault'
};
