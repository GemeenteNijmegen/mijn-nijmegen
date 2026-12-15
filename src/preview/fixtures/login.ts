export const loginData = {
  title: 'Inloggen',
  showGroupNames: true, // false only applies when there is only one group
  authMethodGroups: [
    {
      groupName: 'Voor mezelf',
      authMethods: [
        { methodName: 'digid', methodNiceName: 'DigiD' },
        { methodName: 'IDWallet', methodNiceName: 'ID Wallet' },
        { methodName: 'eherkenning', methodNiceName: 'eHerkenning' },
      ],
    },
    {
      groupName: 'Namens iemand anders',
      authMethods: [
        { methodName: 'walletGemachtigd', methodNiceName: 'ID Wallet' },
        { methodName: 'digidMachtigen', methodNiceName: 'DigiD machtigen' },
      ],
    },
  ],
};
