import { LoginMethodName } from '../../shared/LoginMethodName';

export const loginData = {
  title: 'Inloggen',
  showGroupNames: true, // false only applies when there is only one group
  authMethodGroups: [
    {
      groupName: 'Voor mezelf',
      authMethods: [
        { methodName: LoginMethodName.Digid, methodNiceName: 'DigiD' },
        { methodName: LoginMethodName.IDWallet, methodNiceName: 'ID Wallet' },
        { methodName: LoginMethodName.EHerkenning, methodNiceName: 'eHerkenning' },
      ],
    },
    {
      groupName: 'Namens iemand anders',
      authMethods: [
        { methodName: LoginMethodName.WalletGemachtigd, methodNiceName: 'ID Wallet' },
        { methodName: LoginMethodName.DigidMachtigen, methodNiceName: 'DigiD machtigen' },
      ],
    },
  ],
};
