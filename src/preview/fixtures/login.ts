export const loginData = {
  title: 'Inloggen',
  showGroupNames: true,
  authMethodGroups: [
    {
      groupName: 'Inloggen voor mijzelf',
      authMethods: [
        { methodName: 'digid', methodNiceName: 'DigiD' },
        { methodName: 'IDWallet', methodNiceName: 'ID Wallet' },
        { methodName: 'eherkenning', methodNiceName: 'eHerkenning' },
      ],
    },
    {
      groupName: 'Inloggen namens iemand anders',
      authMethods: [
        { methodName: 'walletGemachtigd', methodNiceName: 'ID Wallet' },
        { methodName: 'digidMachtigen', methodNiceName: 'DigiD machtigen' },
      ],
    },
  ],
};
