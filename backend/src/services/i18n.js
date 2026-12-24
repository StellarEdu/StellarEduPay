'use strict';

/**
 * i18n Service
 *
 * Provides translated strings for fee reminder emails in the six locales
 * supported by StellarEduPay:
 *
 *   en  — English (default)
 *   fr  — French
 *   es  — Spanish
 *   pt  — Portuguese
 *   tpi — Tok Pisin (Papua New Guinea)
 *   ha  — Hausa (Nigeria / West Africa)
 *
 * Usage:
 *   const { t } = require('./i18n');
 *   t('fr', 'greeting')              // → 'Cher Parent/Tuteur,'
 *   t('unknown', 'greeting')         // → falls back to English
 *   t('en', 'reminderNote', { n: 3}) // → 'Note: This is reminder #3. …'
 */

const translations = {
  en: {
    greeting:        'Dear Parent/Guardian,',
    feeReminder:     'This is a reminder that school fees are outstanding.',
    school:          'School',
    feeAmount:       'Fee Amount',
    amountDue:       'Amount Due',
    payPrompt:       'Please arrange payment at your earliest convenience.',
    thanks:          'Thank you,',
    administration:  'Administration',
    unsubscribeText: 'To stop receiving these reminders:',
    reminderNote:    'Note: This is reminder #{{n}}. If you have already paid, please disregard.',
    passwordReset_heading:  'Reset your password',
    passwordReset_greeting: 'Hello,',
    passwordReset_body:     'We received a request to reset your password. Use the link below to choose a new password.',
    passwordReset_button:   'Reset password',
    passwordReset_fallback: 'If the button does not work, copy and paste this link into your browser:',
    passwordReset_expiry:   'This link expires in {{minutes}} minutes.',
    passwordReset_ignore:   'If you did not request a password reset, you can ignore this email.',
    passwordReset_subject:  'Reset your StellarEduPay password',
    passwordReset_signature: 'StellarEduPay',
    lang:                   'en',
    // Issue #2264: template labels grouped by template.
    reminder: {
      studentId:       'ID',
      className:       'Class',
      paymentDue:      'Payment Due',
      support:         'Support',
      portalLink:      'View balances, payment history and receipts',
      portalSuffix:    'in the parent portal.',
      payLink:         'Pay this fee',
      payLinkSuffix:   'without typing a student ID.',
      unsubscribeLink: 'unsubscribe here',
      subjectPrefix:   'Fee Payment Reminder',
      urgentPrefix:    'URGENT: ',
      overduePrefix:   'OVERDUE: ',
    },
    sms: {
      friendly:  'Friendly reminder',
      urgent:    'Urgent reminder',
      overdue:   'Overdue notice',
      body:      '{{urgency}}: {{studentName}} ({{className}}) has unpaid school fees at {{schoolName}}. Outstanding: {{outstanding}}. ',
      due:       'Due: {{deadline}}. ',
      reminderN: '(Reminder #{{n}}) ',
      payPrompt: 'Please arrange payment.',
    },
  },
  fr: {
    greeting:        'Cher Parent/Tuteur,',
    feeReminder:     'Ceci est un rappel que les frais de scolarité sont en attente.',
    school:          'École',
    feeAmount:       'Montant des frais',
    amountDue:       'Montant dû',
    payPrompt:       'Veuillez effectuer le paiement dès que possible.',
    thanks:          'Merci,',
    administration:  'Administration',
    unsubscribeText: 'Pour arrêter de recevoir ces rappels :',
    reminderNote:    'Remarque : Ceci est le rappel n°{{n}}. Si vous avez déjà payé, veuillez ignorer ce message.',
    passwordReset_heading:  'Réinitialisez votre mot de passe',
    passwordReset_greeting: 'Bonjour,',
    passwordReset_body:     'Nous avons reçu une demande de réinitialisation de votre mot de passe. Utilisez le lien ci-dessous pour en choisir un nouveau.',
    passwordReset_button:   'Réinitialiser le mot de passe',
    passwordReset_fallback: 'Si le bouton ne fonctionne pas, copiez et collez ce lien dans votre navigateur :',
    passwordReset_expiry:   'Ce lien expire dans {{minutes}} minutes.',
    passwordReset_ignore:   'Si vous n’avez pas demandé de réinitialisation, vous pouvez ignorer cet e-mail.',
    passwordReset_subject:  'Réinitialisez votre mot de passe StellarEduPay',
    passwordReset_signature: 'StellarEduPay',
    lang:                   'fr',
    reminder: {
      studentId:       'ID',
      className:       'Classe',
      paymentDue:      'Échéance',
      support:         'Assistance',
      portalLink:      'Consulter les soldes, l’historique des paiements et les reçus',
      portalSuffix:    'dans le portail des parents.',
      payLink:         'Payer ces frais',
      payLinkSuffix:   'sans saisir d’identifiant d’élève.',
      unsubscribeLink: 'se désinscrire ici',
      subjectPrefix:   'Rappel de paiement des frais',
      urgentPrefix:    'URGENT : ',
      overduePrefix:   'EN RETARD : ',
    },
    sms: {
      friendly:  'Rappel amical',
      urgent:    'Rappel urgent',
      overdue:   'Avis de retard',
      body:      '{{urgency}} : {{studentName}} ({{className}}) a des frais de scolarité impayés à {{schoolName}}. Solde dû : {{outstanding}}. ',
      due:       'Échéance : {{deadline}}. ',
      reminderN: '(Rappel n°{{n}}) ',
      payPrompt: 'Veuillez effectuer le paiement.',
    },
  },
  es: {
    greeting:        'Estimado Padre/Tutor,',
    feeReminder:     'Este es un recordatorio de que los aranceles escolares están pendientes.',
    school:          'Escuela',
    feeAmount:       'Importe de la tarifa',
    amountDue:       'Importe pendiente',
    payPrompt:       'Por favor, realice el pago a la mayor brevedad posible.',
    thanks:          'Gracias,',
    administration:  'Administración',
    unsubscribeText: 'Para dejar de recibir estos recordatorios:',
    reminderNote:    'Nota: Este es el recordatorio n.º {{n}}. Si ya ha pagado, por favor ignore este mensaje.',
    passwordReset_heading:  'Restablece tu contraseña',
    passwordReset_greeting: 'Hola,',
    passwordReset_body:     'Hemos recibido una solicitud para restablecer tu contraseña. Usa el enlace de abajo para elegir una nueva.',
    passwordReset_button:   'Restablecer contraseña',
    passwordReset_fallback: 'Si el botón no funciona, copia y pega este enlace en tu navegador:',
    passwordReset_expiry:   'Este enlace caduca en {{minutes}} minutos.',
    passwordReset_ignore:   'Si no solicitaste un restablecimiento de contraseña, puedes ignorar este correo.',
    passwordReset_subject:  'Restablece tu contraseña de StellarEduPay',
    passwordReset_signature: 'StellarEduPay',
    lang:                   'es',
  },
  pt: {
    greeting:        'Caro Pai/Responsável,',
    feeReminder:     'Este é um lembrete de que as propinas escolares estão pendentes.',
    school:          'Escola',
    feeAmount:       'Valor da taxa',
    amountDue:       'Valor em dívida',
    payPrompt:       'Por favor, efectue o pagamento o mais brevemente possível.',
    thanks:          'Obrigado,',
    administration:  'Administração',
    unsubscribeText: 'Para deixar de receber estes lembretes:',
    reminderNote:    'Nota: Este é o lembrete n.º {{n}}. Se já pagou, por favor ignore esta mensagem.',
    passwordReset_heading:  'Redefina a sua palavra-passe',
    passwordReset_greeting: 'Olá,',
    passwordReset_body:     'Recebemos um pedido para redefinir a sua palavra-passe. Utilize a ligação abaixo para escolher uma nova.',
    passwordReset_button:   'Redefinir palavra-passe',
    passwordReset_fallback: 'Se o botão não funcionar, copie e cole esta ligação no seu navegador:',
    passwordReset_expiry:   'Esta ligação expira em {{minutes}} minutos.',
    passwordReset_ignore:   'Se não pediu a redefinição da palavra-passe, pode ignorar este e-mail.',
    passwordReset_subject:  'Redefina a sua palavra-passe StellarEduPay',
    passwordReset_signature: 'StellarEduPay',
    lang:                   'pt',
  },
  tpi: {
    // Tok Pisin — Papua New Guinea
    greeting:        'Gutpela Papamama/Gaiden,',
    feeReminder:     'Dispela em wanpela kirap bilong skul mani i stap yet.',
    school:          'Skul',
    feeAmount:       'Bikpela mani bilong skul',
    amountDue:       'Mani i mas baim',
    payPrompt:       'Plis baim mani kwik taim yu inap.',
    thanks:          'Tenkyu,',
    administration:  'Administresin',
    unsubscribeText: 'Sapos yu no laik kisim sampela moa kirap:',
    reminderNote:    'Nots: Dispela em namba {{n}} kirap. Sapos yu baim pinis, plis lusim dispela tok.',
    passwordReset_heading:  'Senisim paswot bilong yu',
    passwordReset_greeting: 'Halo,',
    passwordReset_body:     'Mipela kisim wanpela askim long senisim paswot bilong yu. Yusim link i stap daunbilo long makim nupela paswot.',
    passwordReset_button:   'Senisim paswot',
    passwordReset_fallback: 'Sapos baton i no wok, kopi na pastim dispela link long browser bilong yu:',
    passwordReset_expiry:   'Dispela link bai pinis long {{minutes}} minit.',
    passwordReset_ignore:   'Sapos yu no bin askim long senisim paswot, yu ken lusim dispela imel.',
    passwordReset_subject:  'Senisim paswot bilong yu long StellarEduPay',
    passwordReset_signature: 'StellarEduPay',
    lang:                   'tpi',
  },
  ha: {
    // Hausa — Nigeria / West Africa
    greeting:        'Masoyin Iyaye/Mai Kula,',
    feeReminder:     'Wannan tunasarwa ne cewa kuɗin makaranta har yanzu ba a biya ba.',
    school:          'Makaranta',
    feeAmount:       'Adadin kuɗin makaranta',
    amountDue:       'Adadin da ake bin bashi',
    payPrompt:       'Don Allah ka biya kuɗi da wuri-wuri.',
    thanks:          'Na gode,',
    administration:  'Gudanarwa',
    unsubscribeText: 'Don daina karɓar waɗannan tunatarwa:',
    reminderNote:    'Lura: Wannan shine tunatarwa ta {{n}}. Idan ka riga ka biya, da fatan za ka yi watsi da wannan saƙo.',
    passwordReset_heading:  'Sake saita kalmar wucewa',
    passwordReset_greeting: 'Sannu,',
    passwordReset_body:     'Mun sami buƙatar sake saita kalmar wucewarka. Yi amfani da hanyar da ke ƙasa don zaɓar sabuwa.',
    passwordReset_button:   'Sake saita kalmar wucewa',
    passwordReset_fallback: 'Idan maɓallin bai yi aiki ba, kwafi ka liƙa wannan hanyar a cikin burauzarka:',
    passwordReset_expiry:   'Wannan hanyar za ta ƙare cikin mintuna {{minutes}}.',
    passwordReset_ignore:   'Idan ba ka nemi sake saita kalmar wucewa ba, za ka iya watsi da wannan imel ɗin.',
    passwordReset_subject:  'Sake saita kalmar wucewarka ta StellarEduPay',
    passwordReset_signature: 'StellarEduPay',
    lang:                   'ha',
  },
};

/**
 * Return the translated string for the given locale and key.
 * If the locale is unsupported, falls back to 'en'.
 * If vars are provided, interpolates {{varName}} placeholders in the string.
 *
 * @param {string} locale   - One of: en, fr, es, pt, tpi, ha
 * @param {string} key      - Translation key
 * @param {object} vars     - Optional interpolation variables
 * @returns {string}
 */
function t(locale, key, vars = {}) {
  const dict = translations[locale] || translations.en;
  const template = dict[key] !== undefined ? dict[key] : (translations.en[key] || '');

  if (!Object.keys(vars).length) return template;

  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] != null ? vars[k] : ''));
}

module.exports = { translations, t };
