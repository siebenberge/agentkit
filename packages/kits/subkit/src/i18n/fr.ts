import type { Messages } from './de';

export const fr: Messages = {
  ui: {
    loading: 'Chargement de l’abonnement …',
    errors: {
      generic: 'Une erreur s’est produite. Merci de réessayer.',
      UNAUTHORIZED: 'Tu n’as pas l’autorisation de gérer l’abonnement.',
      SUBSCRIPTION_EXISTS:
        'Un abonnement existe déjà – change plutôt de formule.',
      NO_SUBSCRIPTION: 'Aucun abonnement actif.',
      INVALID_STATE: 'Merci de régler d’abord la facture ouverte.',
      PAYMENT_METHOD_REQUIRED:
        'Merci d’enregistrer d’abord un moyen de paiement.',
      PAYMENT_FAILED:
        'Le paiement a été refusé. Merci de vérifier ton moyen de paiement.',
      BUSY: 'Un paiement ou une modification est déjà en cours. Merci de réessayer dans quelques minutes.',
      PROVIDER_UNAVAILABLE:
        'Le prestataire de paiement est momentanément indisponible. Merci de réessayer dans quelques minutes.',
      PLAN_NOT_PURCHASABLE: 'Cette formule ne peut pas être souscrite.',
      PLAN_NOT_FOUND: 'Cette formule n’existe pas.',
      INVOICE_NOT_FOUND: 'Cette facture n’est plus ouverte.',
      COLLECTION_METHOD_UNAVAILABLE:
        'Ce mode de paiement n’est pas disponible pour le moment.',
      OVERDUE_INVOICE:
        'Une facture précédente est en retard. Merci de la régler d’abord – tu pourras ensuite te réabonner.',
      RATE_LIMITED:
        'Trop de tentatives en peu de temps. Merci de patienter un moment avant de réessayer.',
      PROMOTION_CODE_INVALID: 'Ce code promo n’est pas valable.',
      PROMOTION_CODE_EXPIRED: 'Ce code promo a expiré ou a déjà été utilisé.',
      PROMOTION_CODE_NOT_APPLICABLE:
        'Ce code promo ne s’applique pas à cette formule.',
    },
    toasts: {
      changeUndone: 'Le changement prévu a été annulé.',
      subscribed: 'Ton abonnement est actif. La facture se trouve ci-dessous.',
      trialStarted:
        'Ta période d’essai a commencé. Elle ne coûte rien jusqu’à sa fin.',
      changed: 'Ta formule a été modifiée.',
      scheduled: 'Le changement s’applique dès le {{date}}.',
      canceled: 'Ton abonnement a été résilié.',
      resumed: 'La résiliation a été annulée.',
      unpaused: 'Ton abonnement a repris.',
      invoiceCollection: 'Tu recevras désormais une facture avec QR-facture.',
    },
    notConfigured: {
      title: 'Les paiements en ligne ne sont pas encore configurés',
      description:
        'Les abonnements pourront être souscrits dès que le paiement sera configuré.',
    },
    dunning: {
      pastDueTitle: 'Paiement en attente',
      pastDueDescription:
        'Le dernier paiement n’a pas abouti. Ta formule reste active pour l’instant – merci de régler la facture ouverte ou d’enregistrer un nouveau moyen de paiement.',
      unpaidTitle: 'Ta formule est bloquée',
      unpaidDescription:
        'Les fonctions de ta formule sont bloquées jusqu’au paiement de la facture ouverte. Tes données sont conservées.',
      payWithCard: 'Payer par carte ou TWINT',
      viewInvoice: 'Voir la facture',
    },
    current: {
      title: 'Ta formule : {{plan}}',
      freeDescription:
        'Tu utilises la formule gratuite. Choisis une formule ci-dessous pour plus de fonctions.',
      renewsOn: '{{amount}} {{interval}} – prochaine facturation le {{date}}.',
      trialEndsOn: 'Essai jusqu’au {{date}}, ensuite {{amount}} {{interval}}.',
      endsOn: 'Résilié – ta formule reste active jusqu’au {{date}}.',
      paused:
        'En pause – reprends l’abonnement dès que tu en as à nouveau besoin.',
      pausedUntil: 'En pause jusqu’au {{date}}, puis {{amount}} {{interval}}.',
      pauseScheduled:
        'En pause dès le {{date}} – ta formule reste active jusque-là.',
      scheduledChange: 'Dès le {{date}}, tu passes à {{plan}} ({{interval}}).',
      quantity: '{{quantity}} unités.',
      scheduledQuantity:
        'Dès le {{date}}, tu ne paies plus que {{quantity}} unités.',
      discount: 'Code promo « {{name}} » : {{discount}}, {{duration}}.',
    },
    discount: {
      percent: '−{{percent}} %',
      amount: '−{{amount}}',
      forever: 'tant que l’abonnement court',
      periodsLeft: 'encore {{count}} facturations',
      onePeriodLeft: 'encore une facturation',
      lastPeriod: 'jusqu’au {{date}}',
    },
    status: {
      free: 'Gratuit',
      active: 'Actif',
      trialing: 'Essai',
      past_due: 'Paiement en attente',
      unpaid: 'Bloqué',
      paused: 'En pause',
      canceled: 'Terminé',
      incomplete: 'Incomplet',
      incomplete_expired: 'Expiré',
      canceling: 'Résilié',
    },
    actions: {
      keepPlan: 'Annuler le changement',
      resume: 'Annuler la résiliation',
      unpause: 'Reprendre l’abonnement',
      keepRunning: 'Annuler la pause',
      cancel: 'Résilier l’abonnement',
      back: 'Retour',
      close: 'Fermer',
    },
    plans: {
      title: 'Formules',
      description:
        'Tous les prix TVA incluse. Résiliable en tout temps pour la fin de la période.',
      pausedHint: 'Reprends ton abonnement pour changer de plan.',
      save: '−{{percent}} %',
      current: 'Formule actuelle',
      choose: 'Choisir',
      forever: 'pour toujours',
      perMonth: '/ mois',
      perYear: '/ an',
      perMonthEquivalent: 'soit {{amount}} par mois',
      trial: '{{days}} jours d’essai gratuit',
    },
    interval: {
      month: 'par mois',
      year: 'par an',
      monthToggle: 'Mensuel',
      yearToggle: 'Annuel',
    },
    limits: {
      unlimited: 'Illimité',
    },
    paymentMethod: {
      title: 'Moyen de paiement',
      card: '{{brand}} •••• {{last4}} (valable jusqu’au {{expiry}}) – débité automatiquement.',
      cardFallback: 'Carte',
      invoice: 'Facture avec QR-facture, payable sous {{days}} jours.',
      none: 'Aucun moyen de paiement enregistré.',
      update: 'Changer de moyen de paiement',
      switchToCard: 'Passer à la carte / TWINT',
      switchToInvoice: 'Passer à la facture',
    },
    invoices: {
      title: 'Factures',
      description: 'Factures et quittances de ton abonnement.',
      empty: 'Aucune facture pour l’instant.',
      number: 'Numéro',
      date: 'Date',
      amount: 'Montant',
      status: 'Statut',
      payOnline: 'Payer en ligne',
      view: 'Voir',
    },
    invoiceStatus: {
      open: 'Ouverte',
      paid: 'Payée',
      void: 'Annulée',
      uncollectible: 'Amortie',
      overdue: 'En retard',
      refunded: 'Remboursée',
      partiallyRefunded: 'Partiellement remboursée',
    },
    subscribeDialog: {
      title: 'Souscrire {{plan}}',
      description: '{{amount}} {{interval}}, TVA incluse.',
      trialDescription:
        '{{days}} jours gratuits, puis {{amount}} {{interval}}, TVA incluse.',
      card: 'Carte ou TWINT',
      cardDescription:
        'Enregistré en toute sécurité chez le prestataire de paiement et débité automatiquement.',
      invoice: 'Facture',
      invoiceDescription:
        'Facture avec QR-facture, payable sous {{days}} jours.',
      terms:
        'L’abonnement se renouvelle automatiquement et peut être résilié en tout temps pour la fin de la période.',
      continueToPayment: 'Continuer vers le paiement',
      subscribeWithInvoice: 'Souscrire avec obligation de payer',
      promotionCode: 'Code promo',
      addPromotionCode: 'Saisir un code promo',
      applyPromotionCode: 'Appliquer',
      removePromotionCode: 'Retirer',
      promotionApplied:
        '{{name}} : {{amount}} au lieu de {{price}} {{interval}}, {{duration}}.',
      promotionOnce: 'pour la première facturation',
      promotionPeriods: 'pour les {{count}} premières facturations',
      promotionForever: 'tant que l’abonnement court',
      promotionAfterTrial: 'La réduction commence après l’essai.',
    },
    changeDialog: {
      title: 'Passer à {{plan}}',
      trial:
        'Le changement s’applique immédiatement. Aucun frais pendant l’essai.',
      upgradeCard:
        'Le changement s’applique immédiatement. La différence pour la période restante est débitée de ton moyen de paiement, ensuite {{amount}} {{interval}}.',
      upgradeInvoice:
        'Le changement s’applique immédiatement. Tu reçois une facture pour la différence de la période restante, ensuite {{amount}} {{interval}}.',
      scheduled:
        'Le changement s’applique dès le {{date}}. Tu gardes ta formule actuelle jusque-là, ensuite {{amount}} {{interval}}.',
      confirm: 'Changer de formule',
    },
    cancelDialog: {
      title: 'Résilier l’abonnement ?',
      description:
        'Ta formule reste active jusqu’au {{date}}, ensuite tu passes automatiquement à la formule gratuite. Tu peux annuler la résiliation d’ici là.',
      descriptionNow:
        'Ton abonnement prend fin immédiatement et tu passes au plan gratuit. Les factures ouvertes restent dues.',
      keep: 'Garder l’abonnement',
      confirm: 'Résilier',
    },
    checkout: {
      processingTitle: 'Paiement en cours …',
      processingDescription: 'Cela ne prend que quelques secondes.',
      successTitle: 'Merci beaucoup !',
      successDescription: 'Ton paiement a été reçu.',
      cancelTitle: 'Paiement annulé',
      cancelDescription: 'Rien n’a été débité.',
      failedTitle: 'Paiement échoué',
      failedDescription:
        'Le paiement a été refusé. Merci d’essayer un autre moyen de paiement.',
    },
  },
  email: {
    hello: 'Bonjour {{customerName}}',
    footer:
      'Tu reçois cet e-mail parce que {{customerName}} a un abonnement {{productName}}. Tu gères ton abonnement, ton moyen de paiement et tes factures toi-même en tout temps.',
    labels: {
      plan: 'Formule',
      invoice: 'Facture',
      amount: 'Montant',
    },
    unexpectedReasons: {
      already_paid: 'La facture était déjà payée.',
      void: 'La facture est annulée.',
      amount_mismatch: 'Le montant ne correspond pas à la facture.',
    },
    subscriptionActivated: {
      subject: 'Ton abonnement {{productName}} est actif',
      heading: 'Bienvenue dans {{productName}} {{planName}}',
      body: 'Merci ! Ton abonnement est actif et toutes les fonctions de ta formule sont débloquées.',
      cta: 'Voir l’abonnement',
      dateLabel: 'Prochaine facturation',
    },
    trialStarted: {
      subject: 'Ton essai {{productName}} a commencé',
      heading: 'Bienvenue dans {{productName}} {{planName}}',
      body: 'Tu testes {{planName}} gratuitement, toutes les fonctions de la formule sont débloquées. Rien n’est facturé avant la fin de l’essai, et tu peux résilier à tout moment dans la gestion de l’abonnement.',
      cta: 'Voir l’abonnement',
      dateLabel: 'Essai jusqu’au',
    },
    trialEnding: {
      subject: 'Ton essai {{productName}} se termine le {{date}}',
      heading: 'Ton essai se termine bientôt',
      body: 'Ton essai de {{planName}} se termine le {{date}}. Ensuite, le premier paiement de {{amount}} sera dû. Si tu ne veux pas continuer, résilie avant dans la gestion de l’abonnement : rien ne sera facturé.',
      cta: 'Gérer l’abonnement',
      dateLabel: 'Essai jusqu’au',
    },
    invoiceCreated: {
      subject: 'Nouvelle facture {{invoiceNumber}} de {{productName}}',
      heading: 'Ta facture est prête',
      body: 'Une nouvelle facture de {{amount}} est due pour ton abonnement {{productName}}. Paie-la en ligne ou par virement avec la QR-facture.',
      cta: 'Voir et payer la facture',
      dateLabel: 'Payable jusqu’au',
    },
    paymentSucceeded: {
      subject: 'Confirmation de paiement {{invoiceNumber}}',
      heading: 'Merci pour ton paiement',
      body: 'Nous avons reçu {{amount}} pour ton abonnement {{productName}}.',
      cta: 'Voir la quittance',
      dateLabel: 'Payé le',
    },
    invoiceRefunded: {
      subject: 'Remboursement de la facture {{invoiceNumber}}',
      heading: 'Nous t’avons remboursé',
      body: 'Nous t’avons remboursé {{amount}} pour ton abonnement {{productName}}. Selon le moyen de paiement, il faut quelques jours pour que le montant soit crédité.',
      cta: 'Voir la facture',
      dateLabel: 'Remboursé le',
    },
    subscriptionPaused: {
      subject: 'Ton abonnement {{productName}} sera mis en pause',
      heading: 'Ton abonnement sera mis en pause',
      body: 'Ton abonnement {{productName}} est en pause dès le {{date}}. Ta formule reste active jusque-là, et la pause ne coûte rien. Tu peux reprendre l’abonnement à tout moment.',
      cta: 'Gérer l’abonnement',
      dateLabel: 'En pause dès le',
    },
    paymentFailed: {
      subject: 'Le paiement pour {{productName}} a échoué',
      heading: 'Ton paiement n’a pas abouti',
      body: 'Nous n’avons pas pu débiter {{amount}} de ton moyen de paiement enregistré. Nous réessaierons automatiquement. Mets à jour ton moyen de paiement pour que ton abonnement continue sans interruption.',
      cta: 'Mettre à jour le moyen de paiement',
      dateLabel: 'Prochain essai',
    },
    paymentFailedFinal: {
      subject: 'Ton abonnement {{productName}} est suspendu',
      heading: 'Ton abonnement est suspendu',
      body: 'La dernière tentative de débit de {{amount}} a également échoué. Les fonctions de ta formule sont bloquées jusqu’au paiement de la facture ouverte. Tes données sont conservées.',
      cta: 'Payer maintenant',
      dateLabel: 'Date',
    },
    invoiceOverdue: {
      subject: 'Rappel de paiement : facture {{invoiceNumber}}',
      heading: 'Ta facture est en retard',
      body: 'La facture de {{amount}} est encore ouverte. Merci de la payer dans les prochains jours pour que ton abonnement continue sans interruption.',
      cta: 'Payer la facture',
      dateLabel: 'Échue le',
    },
    invoiceOverdueFinal: {
      subject: 'Ton abonnement {{productName}} est suspendu',
      heading: 'Ton abonnement est suspendu',
      body: 'La facture de {{amount}} est toujours ouverte malgré notre rappel. Les fonctions de ta formule sont bloquées jusqu’à son paiement. Tes données sont conservées.',
      cta: 'Payer la facture',
      dateLabel: 'Échue le',
    },
    cancellationScheduled: {
      subject: 'Résiliation de ton abonnement {{productName}} confirmée',
      heading: 'Nous avons reçu ta résiliation',
      body: 'Nous avons reçu ta résiliation. Ton abonnement {{planName}} reste actif jusqu’au {{date}}, puis tu continues à utiliser {{productName}} avec le plan gratuit. D’ici là, tu peux annuler la résiliation dans la gestion de l’abonnement.',
      cta: 'Gérer l’abonnement',
      dateLabel: 'Actif jusqu’au',
    },
    unexpectedPayment: {
      subject: 'Paiement inattendu pour la facture {{invoiceNumber}}',
      heading: 'Un paiement n’a pas pu être comptabilisé',
      body: '{{customerName}} a payé {{amount}} (transaction {{transactionId}}), mais ce montant ne règle aucune facture ouverte : {{reason}} Vérifie le paiement auprès du prestataire de paiement et rembourse-le si nécessaire.',
      cta: 'Vérifier la facture',
      dateLabel: 'Date',
    },
    subscriptionCanceled: {
      subject: 'Ton abonnement {{productName}} est terminé',
      heading: 'Ton abonnement est terminé',
      body: 'Ton abonnement {{planName}} a pris fin. Tu continues avec la formule gratuite et peux repasser à une formule payante en tout temps.',
      cta: 'Voir les formules',
      dateLabel: 'Terminé le',
    },
    subscriptionCanceledUnpaid: {
      subject: 'Ton abonnement {{productName}} est terminé',
      heading: 'Ton abonnement est terminé',
      body: 'La facture ouverte de ton abonnement {{planName}} est restée impayée. L’abonnement a donc pris fin. Tu continues avec la formule gratuite et pourras te réabonner dès que la facture ouverte sera réglée.',
      cta: 'Voir les formules',
      dateLabel: 'Terminé le',
    },
  },
  invoice: {
    invoice: 'Facture',
    receipt: 'Quittance',
    print: 'Imprimer / PDF',
    vatNumber: 'N° TVA',
    billTo: 'Facturé à',
    date: 'Date',
    period: 'Période de prestation',
    dueDate: 'Payable jusqu’au',
    paidAt: 'Payé le',
    description: 'Description',
    amount: 'Montant',
    subtotal: 'Total hors TVA',
    vat: 'TVA {{rate}} %',
    vatOn: 'TVA {{rate}} % sur {{net}}',
    rounding: 'Arrondi',
    total: 'Total',
    refunded: 'Remboursé le {{date}}',
    balance: 'Total après remboursement',
    bankTransfer:
      'Merci de virer le montant sur {{iban}} avec la référence {{reference}} – ou de payer avec la QR-facture.',
  },
};
